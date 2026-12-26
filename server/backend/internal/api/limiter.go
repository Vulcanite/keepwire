package api

import (
	"net/netip"
	"sync"
	"time"
)

const (
	limitWindow  = 15 * time.Minute
	maxWait      = time.Minute
	addrFree     = 3
	maxAddresses = 1024
	// One address gets at most about 25 tries in a window, so it cannot use up the global limit
	// and lock out the others.
	globalFree = 60
)

// limiter slows down guessing. A try is counted before its result is known, so sending many at
// once does not get around it, and tries that were refused are not counted.
type limiter struct {
	now func() time.Time

	mu     sync.Mutex
	global tries
	byAddr map[netip.Addr]tries
}

type tries struct {
	count int
	start time.Time
	next  time.Time // the next try is allowed at this time
}

func newLimiter(now func() time.Time) *limiter {
	return &limiter{now: now, byAddr: map[netip.Addr]tries{}}
}

// try returns 0 and counts the attempt, or returns how long to wait.
func (l *limiter) try(addr netip.Addr) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	global, one := l.global.at(now), l.byAddr[addr].at(now)
	if wait := max(global.next.Sub(now), one.next.Sub(now)); wait > 0 {
		return wait
	}
	l.global = global.add(now, globalFree)
	if _, known := l.byAddr[addr]; !known && len(l.byAddr) >= maxAddresses {
		l.evict(now)
	}
	l.byAddr[addr] = one.add(now, addrFree)
	return 0
}

func (l *limiter) succeeded(addr netip.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.global = tries{}
	delete(l.byAddr, addr)
}

// evict drops finished windows, or the oldest one if all are current.
func (l *limiter) evict(now time.Time) {
	var oldest netip.Addr
	for a, t := range l.byAddr {
		if t.at(now).count == 0 {
			delete(l.byAddr, a)
		} else if !oldest.IsValid() || t.start.Before(l.byAddr[oldest].start) {
			oldest = a
		}
	}
	if len(l.byAddr) >= maxAddresses {
		delete(l.byAddr, oldest)
	}
}

// at returns t, or a fresh window if t's has ended.
func (t tries) at(now time.Time) tries {
	if now.Sub(t.start) >= limitWindow {
		return tries{start: now}
	}
	return t
}

// add counts one try. After the free ones the wait is 1 s, 2 s, 4 s and so on, up to maxWait.
func (t tries) add(now time.Time, free int) tries {
	t.count++
	if n := t.count - free; n >= 0 {
		t.next = now.Add(min(time.Second<<min(n, 10), maxWait))
	}
	return t
}
