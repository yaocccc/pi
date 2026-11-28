package session

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
)

// Receipts are an optimization, never the source of statistics. A missing
// receipt only causes a replay; the durable event keys decide what is new.
type sourceReceipt struct {
	Sig         sourceVersion
	Zone        string
	Day, Future int
}
type sourceVersion struct {
	Size, Modified int64
	Sample         string
}
type activityReceipts struct{ previous, current map[string]sourceReceipt }

func sourceSignature(f *os.File, st os.FileInfo) (sourceVersion, error) {
	hash := sha256.New()
	const sample = 256
	for _, off := range []int64{0, max(0, st.Size()-sample)} {
		if _, e := io.Copy(hash, io.NewSectionReader(f, off, min(sample, st.Size()-off))); e != nil {
			return sourceVersion{}, e
		}
	}
	return sourceVersion{st.Size(), st.ModTime().UnixNano(), hex.EncodeToString(hash.Sum(nil))}, nil
}
func loadReceipts(path string) *activityReceipts {
	r := &activityReceipts{current: map[string]sourceReceipt{}}
	st, e := os.Lstat(path)
	if e != nil || !st.Mode().IsRegular() || st.Size() > activityShardLimit {
		return r
	}
	f, e := os.Open(path)
	if e != nil {
		return r
	}
	defer f.Close()
	data, e := io.ReadAll(io.LimitReader(f, activityShardLimit+1))
	if e != nil || len(data) > activityShardLimit || json.Unmarshal(data, &r.previous) != nil {
		r.previous = nil
	}
	return r
}
