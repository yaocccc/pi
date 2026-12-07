// Package terminal runs an interactive shell in a private pseudo-terminal.
// Unlike an Agent session it holds no RPC client, session file, or writer lock.
package terminal

import (
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	tea "charm.land/bubbletea/v2"
	"charm.land/cvt"
	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"
)

const (
	maxWidth  = 400
	maxHeight = 150
	maxInput  = 64 << 10
)

type size struct{ w, h int }

func dimensions(w, h int) size { return size{min(max(1, w), maxWidth), min(max(1, h), maxHeight)} }

type input struct {
	key   tea.KeyPressMsg
	paste string
}

type Session struct {
	shell                       string
	updates, stop, done, resize chan struct{}
	inputs                      chan input
	screen                      atomic.Value // immutable string
	wantSize                    atomic.Pointer[size]
	stopOnce                    sync.Once
	inputPaused                 atomic.Bool
}

func (s *Session) ShellName() string        { return s.shell }
func (s *Session) Updates() <-chan struct{} { return s.updates }
func (s *Session) Snapshot() string         { return s.screen.Load().(string) }
func (s *Session) SendKey(k tea.KeyPressMsg) {
	// A held special key is another press in a byte-oriented PTY.
	k.IsRepeat = false
	s.enqueue(input{key: k}, len(k.Text))
}
func (s *Session) Paste(text string) {
	if text != "" {
		s.enqueue(input{paste: text}, len(text))
	}
}
func (s *Session) enqueue(i input, n int) {
	select {
	case <-s.stop:
		return
	default:
	}
	paused := s.inputPaused.Load()
	if paused {
		if i.key.Code != 'c' || i.key.Mod != tea.ModCtrl {
			return
		}
		i.key = tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl}
	}
	if n <= maxInput {
		select {
		case s.inputs <- i:
			if paused {
				s.inputPaused.Store(false)
			}
			return
		default:
		}
	}
	// Don't kill a running job or forward Enter after losing part of a command.
	// Resume only after the user explicitly interrupts the incomplete input.
	s.inputPaused.Store(true)
}
func notify(c chan struct{}) {
	select {
	case c <- struct{}{}:
	default:
	}
}
func (s *Session) Resize(w, h int) { z := dimensions(w, h); s.wantSize.Store(&z); notify(s.resize) }
func (s *Session) requestClose()   { s.stopOnce.Do(func() { close(s.stop) }) }
func (s *Session) Close()          { s.requestClose(); <-s.done }

func launch(cmd *exec.Cmd, tty *os.File, shell string, z size) *Session {
	s := &Session{shell: shell, updates: make(chan struct{}, 1), resize: make(chan struct{}, 1), stop: make(chan struct{}), done: make(chan struct{}), inputs: make(chan input, 128)}
	e := newScreen(z)
	s.screen.Store("")
	// Only drive accesses the mutable emulator, except for its documented
	// concurrent input pipe reader and Close. Never access the PTY in View.
	chunks := make(chan []byte, 2)
	var workers sync.WaitGroup
	workers.Go(func() {
		defer close(chunks)
		for {
			buf := make([]byte, 4096)
			n, err := tty.Read(buf)
			if n > 0 {
				select {
				case chunks <- buf[:n]:
				case <-s.stop:
					return
				}
			}
			if err != nil {
				return
			}
		}
	})
	workers.Go(func() { _, _ = io.Copy(tty, e); s.requestClose() })
	workers.Go(func() { s.drive(e, tty, chunks); s.requestClose() })
	exited := make(chan struct{})
	go func() { waitShell(cmd); close(exited) }()
	go func() {
		select {
		case <-s.stop:
		case <-exited:
			// Drain the last prompt/output. An inherited slave descriptor must
			// not keep an exited shell's tab or waiting commands alive.
			select {
			case <-s.stop:
			case <-time.After(250 * time.Millisecond):
				s.requestClose()
			}
		}
		_ = e.Close()   // releases a blocked emulator reply or SendKey
		_ = tty.Close() // releases both pollable I/O directions and hangs up the tty
		select {
		case <-exited:
		case <-time.After(250 * time.Millisecond):
			_ = cmd.Process.Kill()
			<-exited
		}
		workers.Wait()
		close(s.updates)
		close(s.done)
	}()
	return s
}
func (s *Session) drive(e *cvt.Emulator, tty *os.File, chunks <-chan []byte) {
	paused := false
	publish := func() {
		view := snapshot(e)
		paused = s.inputPaused.Load()
		if paused {
			const note = "Input paused (queue or paste limit). Ctrl+C to resume."
			_, tail, multiline := strings.Cut(view, "\n")
			view = note[:min(len(note), e.Width())] + strings.Repeat(" ", max(0, e.Width()-len(note)))
			if multiline {
				view += "\n" + tail
			}
		}
		s.screen.Store(view)
		notify(s.updates)
	}
	defer publish()
	tick := time.NewTicker(time.Second / 30)
	defer tick.Stop()
	dirty := true
	for {
		select {
		case <-s.stop:
			return
		case p, ok := <-chunks:
			if !ok {
				return
			}
			_, _ = e.Write(p)
			dirty = true
		case i := <-s.inputs:
			if i.paste != "" {
				e.Paste(i.paste)
			} else {
				e.SendKey(uv.KeyPressEvent(i.key))
			}
		case <-s.resize:
			z := s.wantSize.Load()
			if z.w != e.Width() || z.h != e.Height() {
				if resizePTY(tty, *z) != nil {
					return
				}
				e.Resize(z.w, z.h)
				dirty = true
			}
		case <-tick.C:
			if dirty || paused != s.inputPaused.Load() {
				publish()
				dirty = false
			}
		}
	}
}

func newScreen(z size) *cvt.Emulator {
	e := cvt.NewEmulator(z.w, z.h)
	e.SetScrollbackSize(0)
	// Links, titles, clipboard and CWD reports are not part of a snapshot.
	for _, cmd := range []int{0, 1, 2, 7, 8, 52} {
		e.RegisterOscHandler(cmd, func([]byte) bool { return true })
	}
	// Cap counts for instructions which repeat work, not position/color values.
	for _, cmd := range "IZb@LMPSTX" {
		e.RegisterCsiHandler(int(cmd), func(p ansi.Params) bool { n, _, _ := p.Param(0, 1); return n > e.Width()*e.Height() })
	}
	// The emulator remembers even unknown mode numbers in a map. Only
	// admit the bounded range used by ANSI and common DEC extensions.
	for _, final := range "hl" {
		for _, cmd := range []int{int(final), ansi.Command('?', 0, byte(final))} {
			e.RegisterCsiHandler(cmd, func(p ansi.Params) bool {
				for _, v := range p {
					if v.Param(0) > 16384 {
						return true
					}
				}
				return false
			})
		}
	}
	return e
}

// Render cells, not e.Render(): the latter also serializes untrusted OSC 8
// links. Only numeric SGR generated from cell attributes and our own row
// delimiters can reach the outer terminal. Draw the cursor in its own pane.
func snapshot(e *cvt.Emulator) string {
	var out strings.Builder
	pos := e.CursorPosition()
	visible := !e.CursorHidden()
	for y := 0; y < e.Height(); y++ {
		if y > 0 {
			out.WriteByte('\n')
		}
		var last uv.Style
		for x := 0; x < e.Width(); {
			var st uv.Style
			text, width := " ", 1
			if c := e.CellAt(x, y); c != nil && c.Width > 0 {
				st = c.Style
				width = min(c.Width, e.Width()-x)
				text = cellText(c.Content, width)
			}
			if visible && y == pos.Y && x <= pos.X && pos.X < x+width {
				st.Attrs ^= uv.AttrReverse
			}
			if !st.Equal(&last) {
				if !last.IsZero() {
					out.WriteString(ansi.ResetStyle)
				}
				if !st.IsZero() {
					out.WriteString(st.String())
				}
				last = st
			}
			out.WriteString(text)
			x += width
		}
		if !last.IsZero() {
			out.WriteString(ansi.ResetStyle)
		}
	}
	return out.String()
}
func cellText(text string, width int) string {
	if len(text) == 1 && text[0] >= 0x20 && text[0] < 0x7f && width == 1 {
		return text
	}
	if len(text) > 0 && len(text) <= 256 && ansi.StringWidth(text) == width && strings.IndexFunc(text, func(r rune) bool {
		return unicode.IsControl(r) || (unicode.Is(unicode.Cf, r) && r != '\u200d' && r != '\u200c') || r == '\u2028' || r == '\u2029'
	}) < 0 {
		return text
	}
	return strings.Repeat(" ", width)
}
