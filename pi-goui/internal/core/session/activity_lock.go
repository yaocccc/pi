package session

import (
	"context"
	"fmt"
	"os"
	"time"
)

func activityLock(ctx context.Context, path string) (func(), error) {
	f, e := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	st, se := f.Stat()
	ls, le := os.Lstat(path)
	if se != nil || le != nil || !ls.Mode().IsRegular() || !os.SameFile(st, ls) {
		f.Close()
		return nil, fmt.Errorf("invalid ledger lock")
	}
	for {
		if e = ctx.Err(); e != nil {
			f.Close()
			return nil, e
		}
		busy, err := tryActivityLock(f)
		if err != nil {
			f.Close()
			return nil, err
		}
		if !busy {
			return func() { f.Close() }, nil
		}
		select {
		case <-ctx.Done():
			f.Close()
			return nil, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}
