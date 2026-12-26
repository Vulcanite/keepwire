package api

import (
	"fmt"
	"net/netip"
	"testing"
	"time"
)

var (
	attacker = netip.MustParseAddr("10.8.0.66")
	owner    = netip.MustParseAddr("10.8.0.2")
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time          { return c.t }
func (c *fakeClock) advance(d time.Duration) { c.t = c.t.Add(d) }

func TestLimiterGrowsAndResets(t *testing.T) {
	clock := &fakeClock{time.Unix(1e9, 0)}
	l := newLimiter(clock.now)
	for i := range addrFree {
		if wait := l.try(owner); wait != 0 {
			t.Fatalf("free try %d has to wait %v", i, wait)
		}
	}
	for _, want := range []time.Duration{1, 2, 4, 8, 16, 32, 60, 60} {
		wait := l.try(owner)
		if wait != want*time.Second {
			t.Fatalf("wait %v, want %v s", wait, int(want))
		}
		clock.advance(wait)
		if wait := l.try(owner); wait != 0 {
			t.Fatalf("still has to wait %v", wait)
		}
	}
	l.succeeded(owner)
	if wait := l.try(owner); wait != 0 {
		t.Errorf("has to wait %v after a success", wait)
	}
}

func TestOneDeviceCannotLockOutAnother(t *testing.T) {
	clock := &fakeClock{time.Unix(1e9, 0)}
	l := newLimiter(clock.now)
	for range 3 * 60 * 60 {
		l.try(attacker)
		if wait := max(l.global.next.Sub(clock.now()), l.byAddr[owner].next.Sub(clock.now())); wait > 0 {
			t.Fatalf("the owner has to wait %v", wait)
		}
		clock.advance(time.Second)
	}
}

func TestGlobalLimit(t *testing.T) {
	clock := &fakeClock{time.Unix(1e9, 0)}
	l := newLimiter(clock.now)
	allowed := 0
	for i := range 5000 {
		if l.try(netip.MustParseAddr(fmt.Sprintf("10.9.%d.%d", i/250, i%250))) == 0 {
			allowed++
		}
	}
	if allowed != globalFree {
		t.Errorf("%d tries allowed at once from many addresses, want %d", allowed, globalFree)
	}
	for range 100 {
		wait := l.try(owner)
		if wait > maxWait {
			t.Fatalf("wait %v is over the cap", wait)
		}
		clock.advance(wait)
	}
}

func TestLimiterMemoryIsBounded(t *testing.T) {
	clock := &fakeClock{time.Unix(1e9, 0)}
	l := newLimiter(clock.now)
	for i := range 3 * maxAddresses {
		l.global = tries{}
		l.try(netip.AddrFrom4([4]byte{10, 0, byte(i >> 8), byte(i)}))
		clock.advance(time.Millisecond)
	}
	if len(l.byAddr) > maxAddresses {
		t.Errorf("%d addresses kept", len(l.byAddr))
	}
}
