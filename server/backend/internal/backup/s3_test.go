package backup

import (
	"bytes"
	"os"
	"strings"
	"testing"

	"github.com/minio/minio-go/v7"

	"github.com/Vulcanite/keepwire/server/backend/internal/config"
)

// TestRealS3 needs a throwaway S3 server. docs/DEVELOPMENT.md shows how to start one.
func TestRealS3(t *testing.T) {
	r2 := config.R2{
		Endpoint:        os.Getenv("KEEPWIRE_TEST_S3_ENDPOINT"),
		Bucket:          "keepwire-test-backup",
		AccessKeyID:     os.Getenv("KEEPWIRE_TEST_S3_KEY_ID"),
		SecretAccessKey: os.Getenv("KEEPWIRE_TEST_S3_SECRET"),
	}
	if r2.Endpoint == "" {
		t.Skip("KEEPWIRE_TEST_S3_ENDPOINT is not set")
	}
	bucket, err := OpenBucket(r2)
	if err != nil {
		t.Fatal(err)
	}
	if err := bucket.client.MakeBucket(ctx, r2.Bucket, minio.MakeBucketOptions{}); err != nil &&
		minio.ToErrorResponse(err).Code != "BucketAlreadyOwnedByYou" {
		t.Fatal(err)
	}

	f := setupAt(t, nil, r2)
	f.fill(t)
	before, err := bucket.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Run(ctx); err != nil {
		t.Fatal(err)
	}
	after, err := bucket.List(ctx)
	if err != nil || len(after) != len(before)+1 {
		t.Fatalf("%d backups, then %d, %v", len(before), len(after), err)
	}
	newest := after[len(after)-1]
	var got bytes.Buffer
	if err := bucket.Download(ctx, newest.Key, &got); err != nil {
		t.Fatal(err)
	}
	if int64(got.Len()) != newest.Size || newest.Size != *f.Status().LastSizeBytes {
		t.Errorf("downloaded %d bytes, listed %d", got.Len(), newest.Size)
	}
	checkClean(t, got.Bytes())

	// The server must reject data that does not match its hashes.
	bad, err := os.CreateTemp(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	defer bad.Close()
	bad.WriteString("changed")
	bad.Seek(0, 0)
	empty := "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	if err := bucket.upload(ctx, "keepwire/damaged", bad, 7, "1B2M2Y8AsgTpgAmY7PhCfg==", empty); err == nil {
		t.Error("the server accepted data with wrong hashes")
	}

	r2.SecretAccessKey = "wrong-secret"
	f = setupAt(t, nil, r2)
	f.fill(t)
	err = f.Run(ctx)
	if err == nil || strings.Contains(err.Error(), "wrong-secret") || strings.Contains(err.Error(), r2.AccessKeyID) {
		t.Errorf("wrong credentials: %v", err)
	}
	t.Log("wrong credentials:", err)
	if left := f.leftovers(t); len(left) != 0 {
		t.Errorf("temporary files left: %v", left)
	}
}
