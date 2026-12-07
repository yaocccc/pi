//go:build !unix

package runtime

func processBirth(pid int) string                                      { return "" }
func captureDescendants(pid int, birth string) (map[int]string, error) { return nil, nil }
func finishDescendants(children map[int]string) error                  { return nil }
