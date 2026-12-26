package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/Vulcanite/keepwire/server/backend/internal/backup"
	"github.com/Vulcanite/keepwire/server/backend/internal/check"
	"github.com/Vulcanite/keepwire/server/backend/internal/store"
)

type fakeBackup struct{ err error }

func (f *fakeBackup) Run(context.Context) error { return f.err }
func (f *fakeBackup) Status() backup.Status     { return backup.Status{Configured: true} }

type testServer struct {
	*testing.T
	handler    http.Handler
	store      *store.Store
	backup     *fakeBackup
	clock      *fakeClock
	log        *bytes.Buffer
	setupToken string
	token      string // sent with every request when set
}

var testUI = fstest.MapFS{
	"index.html":           {Data: []byte("<!doctype html>app")},
	"favicon.svg":          {Data: []byte("<svg/>")},
	"assets/index-a1b2.js": {Data: []byte("js")},
}

func newTestServer(t *testing.T) *testServer {
	t.Helper()
	st, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "keepwire.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	s := &testServer{T: t, store: st, backup: &fakeBackup{}, log: &bytes.Buffer{}}
	s.clock = &fakeClock{time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
	st.Now = s.clock.now
	if s.setupToken, err = st.EnsureSetupToken(t.Context()); err != nil {
		t.Fatal(err)
	}
	s.handler = New(Options{
		Version: "test", Hosts: []string{"vault.test", "fd00::1"}, Store: st, Backup: s.backup, UI: testUI,
		Log: slog.New(slog.NewTextHandler(s.log, nil)),
	})
	return s
}

// newVault returns a server that is set up with authKey(1) and logged in.
func newVault(t *testing.T) *testServer {
	t.Helper()
	s := newTestServer(t)
	res := s.do("POST", "/setup", s.setupBody())
	res.want(201, "")
	s.token = res.str("token")
	return s
}

func (s *testServer) request(method, target string, body any) *http.Request {
	s.Helper()
	var r *http.Request
	switch b := body.(type) {
	case nil:
		r = httptest.NewRequest(method, target, nil)
	case string:
		r = httptest.NewRequest(method, target, strings.NewReader(b))
	default:
		raw, err := json.Marshal(b)
		if err != nil {
			s.Fatal(err)
		}
		r = httptest.NewRequest(method, target, bytes.NewReader(raw))
	}
	r.Host = "vault.test:8443"
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if s.token != "" {
		r.Header.Set("Authorization", "Bearer "+s.token)
	}
	return r
}

type response struct {
	*httptest.ResponseRecorder
	t    *testing.T
	name string
}

func (s *testServer) send(r *http.Request) response {
	w := httptest.NewRecorder()
	s.handler.ServeHTTP(w, r)
	return response{w, s.T, r.Method + " " + r.URL.String()}
}

func (s *testServer) do(method, path string, body any) response {
	s.Helper()
	return s.send(s.request(method, "/api/v1"+path, body))
}

func (r response) json() map[string]any {
	r.t.Helper()
	var v map[string]any
	if err := json.Unmarshal(r.Body.Bytes(), &v); err != nil {
		r.t.Fatalf("%s: body is not JSON: %q", r.name, r.Body)
	}
	return v
}

func (r response) str(field string) string {
	r.t.Helper()
	v, ok := r.json()[field].(string)
	if !ok {
		r.t.Fatalf("%s: no %s in %s", r.name, field, r.Body)
	}
	return v
}

// want checks the status, and the error code unless it is "".
func (r response) want(status int, code string) {
	r.t.Helper()
	got := ""
	if r.Code >= 400 {
		e, _ := r.json()["error"].(map[string]any)
		got, _ = e["code"].(string)
	}
	if r.Code != status || got != code {
		r.t.Fatalf("%s: got %d %q, want %d %q: %s", r.name, r.Code, got, status, code, r.Body)
	}
}

type object = map[string]any

func b64(n int, fill byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{fill}, n))
}

func authKey(n byte) string { return b64(32, n) }
func envelope(size int) object {
	return object{"v": 1, "nonce": b64(12, 7), "ct": b64(size, 9)}
}
func kdf() object {
	return object{"alg": "argon2id", "memoryKiB": 65536, "iterations": 3, "parallelism": 1, "salt": b64(16, 5)}
}
func itemID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }
func login(key byte) object {
	return object{"authKey": authKey(key), "deviceName": "phone"}
}
func deletion(base int) object {
	return object{"baseRevision": base, "deleted": true, "envelope": envelope(16)}
}
func write(base int) object { return object{"baseRevision": base, "envelope": envelope(272)} }

const testVaultID = "123e4567-e89b-42d3-a456-426614174000"

func (s *testServer) setupBody() object {
	return object{
		"setupToken": s.setupToken, "vaultId": testVaultID, "kdf": kdf(), "authKey": authKey(1),
		"wrappedVaultKey": envelope(48), "deviceName": "laptop",
	}
}

func with(o object, key string, value any) object {
	out := object{}
	for k, v := range o {
		out[k] = v
	}
	out[key] = value
	return out
}

func TestSetup(t *testing.T) {
	s := newTestServer(t)
	if s.do("GET", "/status", nil).json()["initialized"] != false {
		t.Error("initialized before setup")
	}
	s.do("GET", "/prelogin", nil).want(409, "not_initialized")
	s.do("POST", "/login", login(1)).want(409, "not_initialized")
	s.do("POST", "/setup", with(s.setupBody(), "setupToken", "wrong")).want(403, "bad_setup_token")

	res := s.do("POST", "/setup", s.setupBody())
	res.want(201, "")
	if res.str("vaultId") != testVaultID || res.str("expiresAt") != "2026-01-02T15:04:05.000Z" {
		t.Errorf("unexpected response %s", res.Body)
	}
	s.do("POST", "/setup", s.setupBody()).want(409, "already_initialized")

	status := s.do("GET", "/status", nil).json()
	if status["initialized"] != true || status["version"] != "test" {
		t.Errorf("status = %v", status)
	}
	pre := s.do("GET", "/prelogin", nil)
	pre.want(200, "")
	if want, _ := json.Marshal(object{"vaultId": testVaultID, "kdf": kdf()}); !jsonEqual(pre.Body.Bytes(), want) {
		t.Errorf("prelogin = %s", pre.Body)
	}
}

func jsonEqual(a, b []byte) bool {
	var x, y any
	json.Unmarshal(a, &x)
	json.Unmarshal(b, &y)
	return fmt.Sprint(x) == fmt.Sprint(y)
}

func TestSetupValidation(t *testing.T) {
	s := newTestServer(t)
	bad := map[string]object{}
	for name, change := range map[string]struct {
		field string
		value any
	}{
		"uppercase vault id": {"vaultId", strings.ToUpper(testVaultID)},
		"short auth key":     {"authKey", b64(31, 1)},
		"long auth key":      {"authKey", b64(33, 1)},
		"url-safe auth key":  {"authKey", strings.ReplaceAll(b64(32, 0xff), "/", "_")},
		"newline in base64":  {"authKey", authKey(1)[:20] + "\n" + authKey(1)[20:]},
		"wrapped key size":   {"wrappedVaultKey", envelope(64)},
		"long device name":   {"deviceName", strings.Repeat("x", 101)},
		"control character":  {"deviceName", "a\nb"},
		"unknown field":      {"extra", 1},
		"unknown algorithm":  {"kdf", with(kdf(), "alg", "argon2i")},
		"weak memory":        {"kdf", with(kdf(), "memoryKiB", 65535)},
		"huge memory":        {"kdf", with(kdf(), "memoryKiB", 1048577)},
		"few iterations":     {"kdf", with(kdf(), "iterations", 2)},
		"many iterations":    {"kdf", with(kdf(), "iterations", 21)},
		"fraction":           {"kdf", with(kdf(), "iterations", 3.5)},
		"parallelism":        {"kdf", with(kdf(), "parallelism", 2)},
		"short salt":         {"kdf", with(kdf(), "salt", b64(15, 1))},
		"non-canonical salt": {"kdf", with(kdf(), "salt", b64(16, 0)[:21]+"B==")},
	} {
		bad[name] = with(s.setupBody(), change.field, change.value)
	}
	for name, body := range bad {
		t.Run(name, func(t *testing.T) {
			res := s.do("POST", "/setup", body)
			res.t = t
			res.want(400, "bad_request")
		})
	}
	s.do("POST", "/setup", s.setupBody()).want(201, "")
}

func TestStrictBodies(t *testing.T) {
	s := newVault(t)
	good, _ := json.Marshal(login(1))
	for name, body := range map[string]string{
		"empty":         "",
		"null":          "null",
		"array":         "[]",
		"broken":        "{",
		"trailing data": string(good) + "{}",
		"trailing junk": string(good) + "x",
		"unknown field": `{"authKey":"` + authKey(1) + `","deviceName":"a","admin":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			res := s.do("POST", "/login", body)
			res.t = t
			res.want(400, "bad_request")
		})
	}
	s.do("POST", "/login", string(good)+"\n").want(200, "")
	s.do("POST", "/login", `{"authKey":"`+strings.Repeat("A", smallBody)+`"}`).want(413, "too_large")

	for contentType, status := range map[string]int{
		"": 415, "text/plain": 415, "application/x-www-form-urlencoded": 415, "application/json; charset=utf-8": 200,
	} {
		r := s.request("POST", "/api/v1/login", string(good))
		r.Header.Set("Content-Type", contentType)
		if res := s.send(r); res.Code != status {
			t.Errorf("content type %q: got %d, want %d", contentType, res.Code, status)
		}
	}
}

func TestAuthIsRequired(t *testing.T) {
	s := newVault(t)
	good := s.token
	for _, route := range []string{
		"POST /logout", "GET /items?since=0", "PUT /items/" + itemID(1), "POST /rekey",
		"POST /items/batch", "POST /password", "GET /sessions", "DELETE /sessions/x", "GET /system", "POST /backup/run",
	} {
		method, path, _ := strings.Cut(route, " ")
		for _, token := range []string{"", "wrong", good + "x"} {
			s.token = token
			s.do(method, path, nil).want(401, "unauthorized")
		}
	}
	r := s.request("GET", "/api/v1/sessions", nil)
	r.Header.Set("Authorization", good)
	s.send(r).want(401, "unauthorized")

	s.token = good
	s.clock.advance(61 * time.Minute)
	s.do("GET", "/sessions", nil).want(401, "unauthorized")
}

func TestItemLifecycle(t *testing.T) {
	s := newVault(t)
	path := "/items/" + itemID(1)

	res := s.do("PUT", path, write(0))
	res.want(200, "")
	want, _ := json.Marshal(object{
		"id": itemID(1), "revision": 1, "seq": 1, "deleted": false, "envelope": envelope(272), "updatedAt": "2026-01-02T03:04:05.000Z",
	})
	if !jsonEqual(res.Body.Bytes(), want) {
		t.Errorf("record = %s", res.Body)
	}

	conflict := s.do("PUT", path, write(0))
	conflict.want(409, "conflict")
	if cur, _ := conflict.json()["current"].(object); cur["revision"] != 1.0 || cur["envelope"] == nil {
		t.Errorf("current = %v", cur)
	}
	missing := s.do("PUT", "/items/"+itemID(2), write(3))
	missing.want(409, "conflict")
	if cur, present := missing.json()["current"]; !present || cur != nil {
		t.Errorf("current = %v, want null", cur)
	}

	s.do("PUT", path, write(1)).want(200, "")
	s.do("PUT", path, deletion(1)).want(409, "conflict")
	s.do("PUT", "/items/"+itemID(2), deletion(1)).want(409, "conflict")
	gone := s.do("PUT", path, deletion(2))
	gone.want(200, "")
	if g := gone.json(); g["revision"] != 3.0 || g["seq"] != 3.0 || g["deleted"] != true || g["envelope"] == nil {
		t.Errorf("tombstone = %v", g)
	}

	s.do("PUT", path, write(0)).want(409, "conflict")
	if back := s.do("PUT", path, write(3)); back.Code != 200 || back.json()["revision"] != 4.0 {
		t.Errorf("re-creating: %d %s", back.Code, back.Body)
	}
}

func TestSync(t *testing.T) {
	s := newVault(t)
	empty := s.do("GET", "/items?since=0", nil)
	run, _ := empty.json()["run"].(string)
	if len(run) < 20 || !jsonEqual(empty.Body.Bytes(), []byte(`{"seq":0,"items":[],"run":"`+run+`"}`)) {
		t.Errorf("empty sync = %s", empty.Body)
	}
	if again := s.do("GET", "/items?since=0", nil).json()["run"]; again != run {
		t.Errorf("run changed from %q to %q without a restart", run, again)
	}
	if other := newVault(t).do("GET", "/items?since=0", nil).json()["run"]; other == run {
		t.Error("another start has the same run")
	}
	for i := 1; i <= 3; i++ {
		s.do("PUT", "/items/"+itemID(i), write(0)).want(200, "")
	}
	s.do("PUT", "/items/"+itemID(1), deletion(1)).want(200, "")

	for since, want := range map[int]string{0: "2 3 1", 2: "3 1", 3: "1", 4: "", 99: ""} {
		res := s.do("GET", fmt.Sprint("/items?since=", since), nil)
		res.want(200, "")
		var sync struct {
			Seq   int64
			Items []store.ItemRecord
		}
		if err := json.Unmarshal(res.Body.Bytes(), &sync); err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, it := range sync.Items {
			got = append(got, strings.TrimLeft(it.ID[24:], "0"))
		}
		if sync.Seq != 4 || strings.Join(got, " ") != want {
			t.Errorf("since %d: seq %d, items %v, want %q", since, sync.Seq, got, want)
		}
	}
	for _, query := range []string{"", "?since=", "?since=-1", "?since=x", "?since=1.5"} {
		s.do("GET", "/items"+query, nil).want(400, "bad_request")
	}
}

func TestItemValidation(t *testing.T) {
	s := newVault(t)
	path := "/items/" + itemID(1)
	for name, body := range map[string]any{
		"no revision":       object{"envelope": envelope(272)},
		"negative revision": write(-1),
		"no envelope":       object{"baseRevision": 0},
		"version":           with(write(0), "envelope", with(envelope(272), "v", 2)),
		"nonce size":        with(write(0), "envelope", with(envelope(272), "nonce", b64(16, 1))),
		"short ct":          with(write(0), "envelope", envelope(15)),
		"bad base64":        with(write(0), "envelope", with(envelope(272), "ct", "%%%")),
		"unproven delete":   object{"baseRevision": 1, "deleted": true},
		"item as proof":     with(deletion(1), "envelope", envelope(272)),
		"delete of nothing": deletion(0),
		"plaintext field":   with(write(0), "envelope", with(envelope(272), "password", "x")),
	} {
		t.Run(name, func(t *testing.T) {
			res := s.do("PUT", path, body)
			res.t = t
			res.want(400, "bad_request")
		})
	}
	for _, id := range []string{"x", strings.ToUpper("abcdef00-0000-4000-8000-000000000000"), itemID(1) + "0"} {
		s.do("PUT", "/items/"+id, write(0)).want(400, "bad_request")
	}
	s.do("DELETE", path, nil).want(404, "not_found")
	s.do("PUT", path, with(write(0), "envelope", envelope(check.MaxCt+1))).want(413, "too_large")
	s.do("PUT", path, with(write(0), "envelope", envelope(itemBody))).want(413, "too_large")
	s.do("PUT", path, with(write(0), "envelope", envelope(check.MaxCt))).want(200, "")
}

func TestBatch(t *testing.T) {
	s := newVault(t)
	batch := func(writes ...object) object { return object{"items": writes} }
	item := func(id, base int) object { return with(write(base), "id", itemID(id)) }
	s.do("PUT", "/items/"+itemID(1), write(0)).want(200, "")

	res := s.do("POST", "/items/batch", batch(item(1, 1), item(2, 0)))
	res.want(200, "")
	if v := res.json(); v["seq"] != 3.0 || len(v["items"].([]any)) != 2 {
		t.Errorf("batch = %v", v)
	}

	res = s.do("POST", "/items/batch", batch(item(3, 0), item(2, 0), item(1, 0)))
	res.want(409, "conflict")
	if cur, _ := res.json()["current"].(object); cur["id"] != itemID(2) {
		t.Errorf("current = %v, want the first conflict", cur)
	}
	after := s.do("GET", "/items?since=0", nil).json()
	if after["seq"] != 3.0 || len(after["items"].([]any)) != 2 {
		t.Errorf("a failed batch left changes: %v", after)
	}

	s.do("POST", "/items/batch", batch()).want(400, "bad_request")
	s.do("POST", "/items/batch", batch(item(4, 0), item(4, 1))).want(400, "bad_request")
	s.do("POST", "/items/batch", batch(item(4, 0), with(item(5, 0), "id", "x"))).want(400, "bad_request")
	s.do("POST", "/items/batch", strings.Repeat(" ", batchBody+1)).want(413, "too_large")
	var many []object
	for i := range maxBatch + 1 {
		many = append(many, item(100+i, 0))
	}
	s.do("POST", "/items/batch", batch(many...)).want(400, "bad_request")
	s.do("POST", "/items/batch", batch(many[1:]...)).want(200, "")
}

func TestChangePassword(t *testing.T) {
	s := newVault(t)
	first := s.token
	s.token = s.do("POST", "/login", login(1)).str("token")

	newKdf := with(kdf(), "salt", b64(16, 6))
	body := object{"currentAuthKey": authKey(9), "kdf": newKdf, "authKey": authKey(2), "wrappedVaultKey": envelope(48)}
	s.do("POST", "/password", body).want(401, "bad_credentials")
	body["currentAuthKey"] = authKey(1)
	s.do("POST", "/password", with(body, "kdf", with(kdf(), "iterations", 1))).want(400, "bad_request")
	s.do("POST", "/password", with(body, "wrappedVaultKey", envelope(16))).want(400, "bad_request")
	s.do("POST", "/password", with(body, "authKey", "")).want(400, "bad_request")
	if res := s.do("POST", "/password", body); res.Code != 204 || res.Body.Len() != 0 {
		t.Fatalf("got %d %s", res.Code, res.Body)
	}

	s.do("GET", "/sessions", nil).want(200, "")
	s.do("POST", "/login", login(1)).want(401, "bad_credentials")
	res := s.do("POST", "/login", login(2))
	res.want(200, "")
	if salt := res.json()["kdf"].(object)["salt"]; salt != b64(16, 6) {
		t.Errorf("salt = %v", salt)
	}
	s.token = first
	s.do("GET", "/sessions", nil).want(401, "unauthorized")
}

func TestRekey(t *testing.T) {
	s := newVault(t)
	other := s.do("POST", "/login", login(1)).str("token")
	for i := 1; i <= 3; i++ {
		s.do("PUT", "/items/"+itemID(i), write(0)).want(200, "")
	}
	s.do("PUT", "/items/"+itemID(3), deletion(1)).want(200, "") // seq is now 4

	item := func(id, base int) object { return with(write(base), "id", itemID(id)) }
	all := []object{item(1, 1), item(2, 1), with(deletion(2), "id", itemID(3))}
	body := object{
		"currentAuthKey": authKey(1), "kdf": with(kdf(), "salt", b64(16, 6)), "authKey": authKey(2),
		"wrappedVaultKey": envelope(48), "seq": 4, "items": all,
	}
	before := s.do("GET", "/items?since=0", nil).Body.String()
	for name, test := range map[string]struct {
		body   object
		status int
		code   string
	}{
		"wrong password":    {with(body, "currentAuthKey", authKey(9)), 401, "bad_credentials"},
		"newer vault":       {with(body, "seq", 3), 409, "vault_changed"},
		"an item left out":  {with(body, "items", []object{item(1, 1)}), 409, "vault_changed"},
		"wrong revision":    {with(body, "items", []object{item(1, 1), item(2, 5)}), 409, "conflict"},
		"no seq":            {with(body, "seq", nil), 400, "bad_request"},
		"weak kdf":          {with(body, "kdf", with(kdf(), "iterations", 1)), 400, "bad_request"},
		"an item twice":     {with(body, "items", append(all, item(1, 1))), 400, "bad_request"},
		"a deletion forged": {with(body, "items", []object{item(1, 1), item(2, 1), with(item(3, 2), "deleted", true)}), 400, "bad_request"},
	} {
		s.clock.advance(time.Hour / 2) // past the wait after a wrong password
		s.do("GET", "/sessions", nil).want(200, "")
		res := s.do("POST", "/rekey", test.body)
		if res.Code != test.status || !strings.Contains(res.Body.String(), test.code) {
			t.Errorf("%s: got %d %s", name, res.Code, res.Body)
		}
		if after := s.do("GET", "/items?since=0", nil).Body.String(); after != before {
			t.Errorf("%s: a refused rekey changed the items", name)
		}
	}

	// The login key was right each time, so these are not guesses.
	s.clock.advance(time.Hour / 2)
	for range addrFree + 2 {
		s.do("POST", "/rekey", with(body, "seq", 3)).want(409, "vault_changed")
		s.do("POST", "/rekey", with(body, "items", []object{item(1, 5)})).want(409, "conflict")
	}

	res := s.do("POST", "/rekey", body)
	res.want(200, "")
	if v := res.json(); v["seq"] != 7.0 || len(v["items"].([]any)) != 3 {
		t.Errorf("rekey = %v", v)
	}
	s.do("GET", "/sessions", nil).want(200, "")
	s.do("POST", "/login", login(1)).want(401, "bad_credentials")
	s.clock.advance(time.Minute)
	s.do("POST", "/login", login(2)).want(200, "")
	s.token = other
	s.do("GET", "/sessions", nil).want(401, "unauthorized")
}

// slowBody runs during when the handler starts to read, which is after it has checked the session.
type slowBody struct {
	io.Reader
	during func()
}

func (b *slowBody) Read(p []byte) (int, error) {
	if b.during != nil {
		b.during()
		b.during = nil
	}
	return b.Reader.Read(p)
}
func (*slowBody) Close() error { return nil }

func TestSessionEndsWhileARequestArrives(t *testing.T) {
	key := object{"currentAuthKey": authKey(1), "kdf": kdf(), "authKey": authKey(3), "wrappedVaultKey": envelope(48)}
	for path, test := range map[string]struct {
		method string
		body   object
	}{
		"/items/" + itemID(1): {"PUT", write(0)},
		"/items/batch":        {"POST", object{"items": []object{with(write(0), "id", itemID(1))}}},
		"/password":           {"POST", key},
		"/rekey":              {"POST", with(with(key, "seq", 0), "items", []object{})},
	} {
		t.Run(path, func(t *testing.T) {
			s := newVault(t)
			sessions := s.do("GET", "/sessions", nil).json()["sessions"].([]any)
			late := s.request(test.method, "/api/v1"+path, test.body)
			s.token = s.do("POST", "/login", login(1)).str("token")
			late.Body = &slowBody{late.Body, func() {
				s.do("DELETE", "/sessions/"+sessions[0].(object)["id"].(string), nil).want(204, "")
			}}
			s.send(late).want(401, "unauthorized")
			if v := s.do("GET", "/items?since=0", nil).json(); v["seq"] != 0.0 {
				t.Errorf("the late request changed the vault: %v", v)
			}
			s.do("POST", "/login", login(1)).want(200, "") // the keys are still the same
		})
	}
}

// The deadline of the replacement must also hold over HTTP/2, which browsers use.
func TestRekeyMayTakeLong(t *testing.T) {
	const timeout = 300 * time.Millisecond
	for _, http2 := range []bool{false, true} {
		s := newVault(t)
		srv := httptest.NewUnstartedServer(s.handler)
		srv.EnableHTTP2 = http2
		srv.Config.ReadTimeout, srv.Config.WriteTimeout = timeout, timeout
		srv.StartTLS()
		defer srv.Close()

		slowly := func(path string, body object) (*http.Response, error) {
			raw, _ := json.Marshal(body)
			in, out := io.Pipe()
			go func() {
				out.Write(raw[:len(raw)/2])
				time.Sleep(3 * timeout)
				out.Write(raw[len(raw)/2:])
				out.Close()
			}()
			r, err := http.NewRequest("POST", srv.URL+"/api/v1"+path, in)
			if err != nil {
				t.Fatal(err)
			}
			r.Host = "vault.test"
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Authorization", "Bearer "+s.token)
			return srv.Client().Do(r)
		}
		// The limit is real: another route runs into it.
		if res, err := slowly("/items/batch", object{"items": []object{with(write(0), "id", itemID(1))}}); err == nil && res.StatusCode == 200 {
			t.Errorf("HTTP/2 %v: a slow batch was accepted", http2)
		}
		res, err := slowly("/rekey", object{
			"currentAuthKey": authKey(1), "kdf": kdf(), "authKey": authKey(2), "wrappedVaultKey": envelope(48), "seq": 0, "items": []object{},
		})
		if err != nil {
			t.Fatalf("HTTP/2 %v: %v", http2, err)
		}
		body, err := io.ReadAll(res.Body)
		if res.StatusCode != 200 || err != nil || (res.ProtoMajor == 2) != http2 {
			t.Errorf("%s: got %d %s, %v", res.Proto, res.StatusCode, body, err)
		}
	}
}

func TestRekeyOfAnEmptyVault(t *testing.T) {
	s := newVault(t)
	body := object{
		"currentAuthKey": authKey(1), "kdf": kdf(), "authKey": authKey(2), "wrappedVaultKey": envelope(48), "seq": 0, "items": []object{},
	}
	res := s.do("POST", "/rekey", body)
	if !jsonEqual(res.Body.Bytes(), []byte(`{"seq":0,"items":[]}`)) {
		t.Errorf("got %d %s", res.Code, res.Body)
	}
}

// Deletions made before they were signed have no envelope. They may stay as they are.
func TestRekeyLeavesUnsignedDeletions(t *testing.T) {
	s := newVault(t)
	s.do("PUT", "/items/"+itemID(1), write(0)).want(200, "")
	if _, err := s.store.DB().Exec(`UPDATE items SET deleted = 1, envelope = NULL`); err != nil {
		t.Fatal(err)
	}
	body := object{
		"currentAuthKey": authKey(1), "kdf": kdf(), "authKey": authKey(2), "wrappedVaultKey": envelope(48), "seq": 1, "items": []object{},
	}
	s.do("POST", "/rekey", body).want(200, "")
	if got := s.do("GET", "/items?since=0", nil).json()["items"].([]any)[0].(object); got["envelope"] != nil || got["deleted"] != true {
		t.Errorf("old deletion = %v", got)
	}
}

func TestSessions(t *testing.T) {
	s := newVault(t)
	s.clock.advance(time.Second)
	other := s.do("POST", "/login", login(1)).str("token")

	list := s.do("GET", "/sessions", nil).json()["sessions"].([]any)
	if len(list) != 2 {
		t.Fatalf("sessions = %v", list)
	}
	mine, theirs := list[0].(object), list[1].(object)
	if mine["current"] != true || theirs["current"] != false || mine["deviceName"] != "laptop" || theirs["deviceName"] != "phone" {
		t.Errorf("sessions = %v", list)
	}
	path := "/sessions/" + theirs["id"].(string)
	s.do("DELETE", path, nil).want(204, "")
	s.do("DELETE", path, nil).want(404, "not_found")

	s.do("POST", "/logout", nil).want(204, "")
	s.do("GET", "/sessions", nil).want(401, "unauthorized")
	s.token = other
	s.do("GET", "/sessions", nil).want(401, "unauthorized")
}

func TestLoginRateLimit(t *testing.T) {
	s := newVault(t)
	from := func(addr string, key byte) response {
		r := s.request("POST", "/api/v1/login", login(key))
		r.RemoteAddr = addr + ":1000"
		return s.send(r)
	}
	for range addrFree {
		from("10.8.0.66", 9).want(401, "bad_credentials")
	}
	limited := from("10.8.0.66", 1)
	limited.want(429, "rate_limited")
	if got := limited.Header().Get("Retry-After"); got != "1" {
		t.Errorf("Retry-After = %q", got)
	}
	from("10.8.0.2", 1).want(200, "")

	r := s.request("POST", "/api/v1/password", object{
		"currentAuthKey": authKey(1), "kdf": kdf(), "authKey": authKey(2), "wrappedVaultKey": envelope(48),
	})
	r.RemoteAddr = "10.8.0.66:1000"
	s.send(r).want(429, "rate_limited")

	s.clock.advance(time.Second)
	from("10.8.0.66", 1).want(200, "")
	from("10.8.0.66", 9).want(401, "bad_credentials")
}

func TestBackupRun(t *testing.T) {
	s := newVault(t)
	res := s.do("GET", "/system", nil)
	res.want(200, "")
	if v := res.json(); v["version"] != "test" || v["certExpiresAt"] != nil || v["backup"].(object)["configured"] != true {
		t.Errorf("system = %v", v)
	}
	s.do("POST", "/backup/run", nil).want(200, "")
	for err, want := range map[error]response{
		backup.ErrNotConfigured: {name: "backup_not_configured"},
		backup.ErrRunning:       {name: "backup_running"},
	} {
		s.backup.err = err
		s.do("POST", "/backup/run", nil).want(409, want.name)
	}
	s.backup.err = errors.New("no such bucket")
	s.do("POST", "/backup/run", nil).want(502, "backup_failed")
}

func TestHostAndOrigin(t *testing.T) {
	s := newTestServer(t)
	for _, tt := range []struct {
		host, origin string
		tls          bool
		status       int
		code         string
	}{
		{host: "vault.test", status: 200},
		{host: "VAULT.test:1", status: 200},
		{host: "[fd00::1]:8443", status: 200},
		{host: "[fd00::1]", status: 200},
		{host: "evil.test", status: 421, code: "bad_host"},
		{host: "vault.test.evil.test", status: 421, code: "bad_host"},
		{host: "", status: 421, code: "bad_host"},
		{host: "vault.test:8443", origin: "https://vault.test:8443", tls: true, status: 200},
		{host: "vault.test:8443", origin: "http://vault.test:8443", status: 200},
		{host: "vault.test:8443", origin: "http://vault.test:8443", tls: true, status: 403, code: "bad_origin"},
		{host: "vault.test:8443", origin: "https://vault.test", tls: true, status: 403, code: "bad_origin"},
		{host: "vault.test", origin: "https://evil.test", tls: true, status: 403, code: "bad_origin"},
		{host: "vault.test", origin: "null", status: 403, code: "bad_origin"},
		{host: "vault.test", origin: "chrome-extension://abcdef", status: 200},
		{host: "vault.test", origin: "moz-extension://abcdef", status: 200},
	} {
		for _, path := range []string{"/api/v1/status", "/"} {
			r := s.request("GET", path, nil)
			r.Host = tt.host
			if tt.origin != "" {
				r.Header.Set("Origin", tt.origin)
			}
			if tt.tls {
				r.TLS = &tls.ConnectionState{}
			}
			res := s.send(r)
			res.name = fmt.Sprintf("%s %+v", path, tt)
			res.want(tt.status, tt.code)
			if res.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Error("a CORS header was sent")
			}
		}
	}
}

func TestSecurityHeaders(t *testing.T) {
	s := newTestServer(t)
	for _, path := range []string{"/", "/assets/index-a1b2.js", "/api/v1/status", "/api/v1/sessions", "/api/nope"} {
		r := s.request("GET", path, nil)
		h := s.send(r).Header()
		for name, want := range map[string]string{
			"Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
			"Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin",
			"Permissions-Policy": permissionsPolicy, "Strict-Transport-Security": "",
		} {
			if got := h.Get(name); got != want {
				t.Errorf("%s: %s = %q", path, name, got)
			}
		}
		r.TLS = &tls.ConnectionState{}
		if s.send(r).Header().Get("Strict-Transport-Security") == "" {
			t.Errorf("%s: no HSTS over TLS", path)
		}
	}
}

func TestUI(t *testing.T) {
	s := newTestServer(t)
	for _, tt := range []struct {
		path, contentType, cache, body string
		status                         int
	}{
		{"/", "text/html; charset=utf-8", "no-store", "<!doctype html>app", 200},
		{"/index.html", "text/html; charset=utf-8", "no-store", "<!doctype html>app", 200},
		{"/items/123", "text/html; charset=utf-8", "no-store", "<!doctype html>app", 200},
		{"/favicon.svg", "image/svg+xml", "no-store", "<svg/>", 200},
		{"/assets/index-a1b2.js", "text/javascript; charset=utf-8", "public, max-age=31536000, immutable", "js", 200},
		{"/assets/index-old.js", "application/json", "no-store", "", 404},
		{"/assets/", "application/json", "no-store", "", 404},
		{"/api/v1/nope", "application/json", "no-store", "", 404},
		{"/api/v1/login", "application/json", "no-store", "", 404},
	} {
		res := s.send(s.request("GET", tt.path, nil))
		h := res.Header()
		if res.Code != tt.status || h.Get("Content-Type") != tt.contentType || h.Get("Cache-Control") != tt.cache {
			t.Errorf("%s: %d %q %q", tt.path, res.Code, h.Get("Content-Type"), h.Get("Cache-Control"))
		}
		if tt.body != "" && res.Body.String() != tt.body {
			t.Errorf("%s: body %q", tt.path, res.Body)
		}
	}
	s.send(s.request("POST", "/", nil)).want(404, "not_found")

	s.handler = New(Options{Hosts: []string{"vault.test"}, Store: s.store, UI: fstest.MapFS{}, Log: slog.New(slog.DiscardHandler)})
	if res := s.send(s.request("GET", "/", nil)); res.Code != 503 || !strings.Contains(res.Body.String(), "make frontend") {
		t.Errorf("without a UI: %d %s", res.Code, res.Body)
	}
}

func TestInternalErrorsAreHidden(t *testing.T) {
	s := newVault(t)
	s.store.Close()
	res := s.do("GET", "/items?since=0", nil)
	res.want(500, "internal")
	if strings.Contains(res.Body.String(), "sql") {
		t.Errorf("the response has internals: %s", res.Body)
	}
}

func TestSecretsAreNotLogged(t *testing.T) {
	s := newVault(t)
	s.do("POST", "/login", login(9)).want(401, "bad_credentials")
	token := s.do("POST", "/login", login(1)).str("token")
	s.do("POST", "/login", `{"authKey":"`+authKey(1)+`"`).want(400, "bad_request")
	for _, secret := range []string{s.setupToken, s.token, token, authKey(1), authKey(9)} {
		if strings.Contains(s.log.String(), secret) {
			t.Errorf("a secret is in the log:\n%s", s.log)
		}
	}
	if !strings.Contains(s.log.String(), "wrong credentials") {
		t.Error("a failed login is not logged")
	}
}
