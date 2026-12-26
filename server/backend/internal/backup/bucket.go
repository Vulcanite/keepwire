package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/Vulcanite/keepwire/server/backend/internal/config"
)

const prefix = "keepwire/"

// Names sort by time, so the last one is the newest.
var keyPattern = regexp.MustCompile(`^keepwire/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.db\.gz$`)

func keyFor(t time.Time) string { return prefix + t.UTC().Format("2006-01-02T15-04-05Z") + ".db.gz" }

// IsKey reports whether s names a backup in the bucket.
func IsKey(s string) bool { return keyPattern.MatchString(s) }

// Bucket is the S3-compatible bucket that holds the backups.
type Bucket struct {
	client minio.Core
	cfg    config.R2
}

type Object struct {
	Key  string
	Size int64
}

func OpenBucket(cfg config.R2) (*Bucket, error) {
	if !cfg.Configured() {
		return nil, ErrNotConfigured
	}
	u, err := url.Parse(cfg.Endpoint)
	if err != nil {
		return nil, errors.New("KEEPWIRE_R2_ENDPOINT is not a URL")
	}
	if strings.Trim(u.Path, "/") != "" {
		return nil, errors.New("KEEPWIRE_R2_ENDPOINT must end after the host name; put the bucket name in KEEPWIRE_R2_BUCKET")
	}
	if ip := net.ParseIP(u.Hostname()); u.Scheme != "https" && (ip == nil || !ip.IsLoopback()) {
		return nil, errors.New("KEEPWIRE_R2_ENDPOINT must start with https://")
	}
	opts := &minio.Options{
		Creds:      credentials.NewStaticV4(cfg.AccessKeyID, cfg.SecretAccessKey, ""),
		Secure:     u.Scheme == "https",
		MaxRetries: 3,
	}
	if strings.HasSuffix(u.Hostname(), ".r2.cloudflarestorage.com") {
		opts.Region = "auto" // the only one R2 has; other services are asked for theirs
	}
	client, err := minio.New(u.Host, opts)
	if err != nil {
		return nil, err
	}
	return &Bucket{client: minio.Core{Client: client}, cfg: cfg}, nil
}

// List returns the backups, oldest first. Other objects are ignored.
func (b *Bucket) List(ctx context.Context) ([]Object, error) {
	ctx, cancel := context.WithCancel(ctx) // stops the listing if we return early
	defer cancel()
	var out []Object
	for o := range b.client.Client.ListObjects(ctx, b.cfg.Bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
		if o.Err != nil {
			return nil, b.clean(o.Err)
		}
		if IsKey(o.Key) {
			out = append(out, Object{Key: o.Key, Size: o.Size})
		}
	}
	slices.SortFunc(out, func(a, b Object) int { return strings.Compare(a.Key, b.Key) })
	return out, nil
}

// Download copies one backup to w.
func (b *Bucket) Download(ctx context.Context, key string, w io.Writer) error {
	obj, err := b.client.Client.GetObject(ctx, b.cfg.Bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return b.clean(err)
	}
	defer obj.Close()
	if _, err := io.Copy(w, obj); err != nil {
		return b.clean(err)
	}
	return nil
}

// upload sends f in one request, so a backup is either there in full or not at all. The service
// checks the data against both hashes: MD5 as Content-MD5, SHA-256 as part of the signature.
func (b *Bucket) upload(ctx context.Context, key string, f *os.File, size int64, md5Base64, sha256Hex string) error {
	opts := minio.PutObjectOptions{
		ContentType:          "application/gzip",
		DisableContentSha256: true, // despite the name, this makes minio-go sign our hash as it is
	}
	if _, err := b.client.PutObject(ctx, b.cfg.Bucket, key, f, size, md5Base64, sha256Hex, opts); err != nil {
		return b.clean(err)
	}
	info, err := b.client.StatObject(ctx, b.cfg.Bucket, key, minio.StatObjectOptions{})
	if err != nil {
		return fmt.Errorf("check the upload: %w", b.clean(err))
	}
	if info.Size != size {
		return fmt.Errorf("the uploaded backup is %d bytes, expected %d", info.Size, size)
	}
	return nil
}

// clean makes a storage error safe to log and show: short, one line and without credentials.
func (b *Bucket) clean(err error) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	msg := err.Error()
	if code := minio.ToErrorResponse(err).Code; code != "" {
		msg = code + ": " + msg
	}
	msg = strings.NewReplacer(b.cfg.SecretAccessKey, "[secret]", b.cfg.AccessKeyID, "[key id]", "\n", " ").Replace(msg)
	return fmt.Errorf("storage: %.300s", msg)
}
