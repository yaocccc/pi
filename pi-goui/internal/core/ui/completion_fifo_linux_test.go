package ui

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestDirectoryCompletionFollowsExplicitSymlink(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.MkdirAll(filepath.Join(target, "child"), 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	files, err := scanFileChoices(context.Background(), link, false)
	if err != nil || len(files) != 1 || files[0].name != "child" || !files[0].dir {
		t.Fatalf("mention via link: %v, %v", files, err)
	}
	dirs, err := scanCwdChoices(context.Background(), root, "link/")
	if err != nil || len(dirs) == 0 || dirs[0].Label != "child/" {
		t.Fatalf("cwd via link: %v, %v", dirs, err)
	}
}

func TestDirectoryCompletionRejectsFIFO(t *testing.T) {
	for _, kind := range []string{"mention", "cwd"} {
		t.Run(kind, func(t *testing.T) {
			m := testModel(t, "")
			path := filepath.Join(m.opts.Cwd, "pipe")
			if err := unix.Mkfifo(path, 0600); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			if kind == "mention" {
				m.current().setValue("@pipe/")
				cmd := m.ensureFileCompletion()
				if cmd == nil {
					t.Fatal("missing scan")
				}
				go func() { done <- cmd().(filesMsg).err }()
			} else {
				go func() { _, err := scanCwdChoices(context.Background(), m.opts.Cwd, "pipe/"); done <- err }()
			}
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("accepted FIFO as directory")
				}
			case <-time.After(time.Second):
				// Release a broken scanner so cleanup can join it even on failure.
				writer, err := os.OpenFile(path, os.O_RDWR|unix.O_NONBLOCK, 0)
				if err != nil {
					t.Fatal(err)
				}
				<-done
				writer.Close()
				t.Fatal("scan waited for a FIFO writer")
			}
			closed := make(chan struct{})
			go func() { m.fileReader.close(); close(closed) }()
			select {
			case <-closed:
			case <-time.After(time.Second):
				t.Fatal("shutdown blocked behind directory scan")
			}
		})
	}
}
