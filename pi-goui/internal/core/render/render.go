// Package render contains pure, terminal-safe presentation of session records.
package render

import (
	"html"
	"maps"
	"strings"
	"unicode"
	"unicode/utf8"

	"charm.land/glamour/v2"
	gansi "charm.land/glamour/v2/ansi"
	"charm.land/glamour/v2/styles"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/extensionapi"
	frames "pi-goui/internal/core/render/frame"
	"pi-goui/internal/core/session"
)

type Options struct {
	Tools            *ToolViews // Optional immutable presentation provider; nil uses native/generic views.
	ShowToolActivity bool       // Live-only recent-call card; never enabled for saved history alone.
	activityGroup    string
	Width            int
	MessageCount     int
	// AssistantTitle is the current model's display name (or ID).
	AssistantTitle            string
	AssistantStats            map[string]string // Frozen working metrics keyed by a block in the bubble.
	ExpandTools, ShowThinking bool
	// An explicit entry overrides ExpandTools, permitting individual collapse.
	Expanded map[string]bool
}

// ContentSpan identifies selectable content cells on a rendered line. A false
// Content marks frame decoration; an empty true span preserves a blank body row.
type ContentSpan struct {
	Start, End int
	Content    bool
}

type Document struct {
	IsDashboard       bool
	dashboardActivity *dashboardActivity
	messageTargets    []messageTarget
	ActivityRows      []int // Heading rows animated by the UI without rebuilding the transcript.
	ImageLinks        []ImageLink
	DocumentRows
	Blocks       []Block
	MessageCount int
}

// Start is inclusive and End exclusive, in zero-based terminal lines of Text.
// Tool blocks inside an assistant bubble have their own non-overlapping ranges.
type Block = extensionapi.Block

// Clean removes all terminal commands and control characters from untrusted
// records before Markdown parsing. Renderer-generated SGR is never fed into it.
func Clean(s string) string {
	return strings.Map(cleanRune, ansi.Strip(s))
}

// cleanRune is Clean's per-rune policy; a negative result drops the rune.
func cleanRune(r rune) rune {
	if r == '\n' {
		return r
	}
	if r == '\t' {
		return ' '
	}
	if unicode.IsControl(r) || r == '\u202e' || r == '\u202d' || (r >= '\u2066' && r <= '\u2069') {
		return -1
	}
	return r
}

// entityMark stands in for the '&' of a character reference that decodes to
// a control. The Markdown renderer unescapes entities after Clean has run, so
// such a reference must stay literal; cleanRendered restores the '&'. A
// noncharacter cannot collide with legitimate text.
const entityMark = '\ufdd0'

func guardEntities(s string) string {
	if !strings.ContainsRune(s, '&') && !strings.ContainsRune(s, entityMark) {
		return s
	}
	s = strings.ReplaceAll(s, string(entityMark), "")
	var out strings.Builder
	for {
		i := strings.IndexByte(s, '&')
		if i < 0 {
			break
		}
		// A superset of what html.UnescapeString consumes for one reference.
		end := i + 1
		for end < len(s) && (s[end] == '#' || s[end] >= '0' && s[end] <= '9' || s[end]|0x20 >= 'a' && s[end]|0x20 <= 'z') {
			end++
		}
		if end < len(s) && s[end] == ';' {
			end++
		}
		out.WriteString(s[:i])
		if strings.IndexFunc(html.UnescapeString(s[i:end]), func(r rune) bool { return r != '\t' && cleanRune(r) != r }) >= 0 {
			out.WriteRune(entityMark)
		} else {
			out.WriteByte('&')
		}
		s = s[i+1:]
	}
	out.WriteString(s)
	return out.String()
}

// cleanRendered applies Clean's policy to Markdown output, where decoded
// entities may have reintroduced controls. Only the renderer's own SGR and
// OSC 8 sequences keep their ESC; anything else becomes inert text.
func cleanRendered(s string) string {
	var out strings.Builder
	last := 0
	for i := 0; i < len(s); {
		if s[i] == '\n' || s[i] >= ' ' && s[i] < 0x7f {
			i++
			continue
		}
		if s[i] == '\x1b' {
			if n := rendererSequence(s[i:]); n > 0 {
				if strings.ContainsRune(s[i:i+n], entityMark) { // link destination
					out.WriteString(s[last:i])
					out.WriteString(strings.ReplaceAll(s[i:i+n], string(entityMark), "&"))
					last = i + n
				}
				i += n
				continue
			}
		}
		r, n := utf8.DecodeRuneInString(s[i:])
		keep := cleanRune(r)
		if r == entityMark {
			keep = '&'
		}
		if keep != r || (r == utf8.RuneError && n == 1) {
			out.WriteString(s[last:i])
			if keep >= 0 {
				out.WriteRune(keep)
			}
			last = i + n
		}
		i += n
	}
	if last == 0 {
		return s
	}
	out.WriteString(s[last:])
	return out.String()
}

// rendererSequence returns the length of a leading SGR or OSC 8 sequence.
func rendererSequence(s string) int {
	if strings.HasPrefix(s, "\x1b[") {
		i := 2
		for i < len(s) && s[i] >= '0' && s[i] <= ';' {
			i++
		}
		if i < len(s) && s[i] == 'm' {
			return i + 1
		}
	} else if rest, ok := strings.CutPrefix(s, "\x1b]8;"); ok {
		end := strings.IndexAny(rest, "\a\x1b\n")
		if end < 0 || strings.IndexFunc(rest[:end], func(r rune) bool { return cleanRune(r) != r }) >= 0 {
			return 0
		}
		if rest[end] == '\a' {
			return 4 + end + 1
		}
		if strings.HasPrefix(rest[end:], "\x1b\\") {
			return 4 + end + 2
		}
	}
	return 0
}
func paint(s, color string) string {
	if color == "" {
		return s
	}
	return lipgloss.NewStyle().Foreground(lipgloss.Color(color)).Render(s)
}
func oneLine(s string) string { return strings.Join(strings.Fields(Clean(s)), " ") }
func fit(s string, width int) string {
	if width <= 0 {
		return ""
	}
	return ansi.Truncate(s, width, "…")
}
func lines(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}
func wrap(s string, width int) []string {
	// Byte length is an upper bound on cell width, even with escapes and
	// wide graphemes. Already-short rows need only split at existing newlines.
	if len(s) <= width {
		return lines(s)
	}
	return lines(ansi.Hardwrap(s, max(1, width), true))
}

func newMarkdownRenderer(width int, theme config.Theme, preserveLines bool) (*glamour.TermRenderer, error) {
	style := styles.DarkStyleConfig
	zero := uint(0)
	style.Document.Margin = &zero
	style.Document.BlockPrefix, style.Document.BlockSuffix = "", ""
	style.Document.Color = &theme.Text
	style.CodeBlock.Margin = &zero
	style.CodeBlock.Theme = ""
	style.CodeBlock.Chroma = &gansi.Chroma{
		Text:          gansi.StylePrimitive{Color: &theme.Text},
		Comment:       gansi.StylePrimitive{Color: &theme.Muted},
		Keyword:       gansi.StylePrimitive{Color: &theme.Warning},
		NameFunction:  gansi.StylePrimitive{Color: &theme.Accent},
		LiteralString: gansi.StylePrimitive{Color: &theme.Success},
		LiteralNumber: gansi.StylePrimitive{Color: &theme.Accent},
	}
	style.Heading.Color, style.Link.Color, style.LinkText.Color = &theme.Accent, &theme.Muted, &theme.Accent
	style.H1.BackgroundColor, style.H1.Color = nil, &theme.Accent
	style.Code.BackgroundColor, style.Code.Color = nil, &theme.Accent
	opts := []glamour.TermRendererOption{glamour.WithStyles(style), glamour.WithWordWrap(max(1, width)), glamour.WithTableWrap(true)}
	if preserveLines {
		opts = append(opts, glamour.WithPreservedNewLines())
	}
	return glamour.NewTermRenderer(opts...)
}

type markdownRenderer struct {
	width         int
	theme         config.Theme
	term          *glamour.TermRenderer
	preserveLines bool
}

func markdown(text string, width int, theme config.Theme, preserveLines bool) []string {
	r := markdownRenderer{width: width, theme: theme, preserveLines: preserveLines}
	return r.render(text)
}

func (r *markdownRenderer) render(text string) []string {
	text = Clean(text)
	if strings.TrimSpace(text) == "" {
		return nil
	}
	if r.term == nil {
		r.term, _ = newMarkdownRenderer(r.width, r.theme, r.preserveLines)
		if r.term == nil {
			return visualWrap(text, r.width)
		}
	}
	rendered, err := r.term.Render(guardEntities(text))
	if err != nil {
		r.term = nil // Don't reuse partially rendered parser state.
		return visualWrap(text, r.width)
	}
	// A second, ANSI-aware hard wrap handles unbroken code, URLs, wide tables,
	// and graphemes that the Markdown renderer cannot soft-wrap.
	return visualWrap(cleanRendered(strings.Trim(rendered, "\n")), r.width)
}

// compactBubble removes only end-of-row layout padding (not leading/code
// indentation). ANSI-aware truncation retains generated colors and resets.
func compactBubble(body []string, title string, available int) ([]string, int) {
	rows := make([]string, len(body))
	width := ansi.StringWidth(title) + 6
	for i, row := range body {
		visible := strings.TrimRight(ansi.Strip(row), " \t")
		cells := ansi.StringWidth(visible)
		if cells > 0 {
			rows[i] = ansi.Truncate(row, cells, "")
		}
		width = max(width, cells+4)
	}
	return rows, min(available, width)
}

func frame(body []string, title string, width int, kind string, right bool, available int, themes ...config.Theme) []string {
	rows, _ := frameContent(body, title, width, kind, right, available, themes...)
	return rows
}

func frameContent(body []string, title string, width int, kind string, right bool, available int, themes ...config.Theme) ([]string, []ContentSpan) {
	width = max(4, width)
	title = fit(oneLine(title), width-6)
	middle := strings.Repeat("─", width-2)
	if title != "" {
		middle = "─ " + title + " " + strings.Repeat("─", max(0, width-5-ansi.StringWidth(title)))
	}
	head := frames.Border(kind, "topLeft", "╭") + frames.Border(kind, "top", middle) + frames.Border(kind, "topRight", "╮")
	out := make([]string, 1, len(body)+2)
	out[0] = head
	spans := make([]ContentSpan, 1, len(body)+2)
	leftBorder, rightBorder := frames.Border(kind, "left", "│"), frames.Border(kind, "right", "│")
	left := 2
	if right {
		left += max(0, available-width)
	}
	for _, row := range body {
		// body already wrapped; preserve all rows rather than truncating content.
		for _, part := range wrap(row, width-4) {
			spans = append(spans, ContentSpan{Start: left, End: left + ansi.StringWidth(strings.TrimRight(ansi.Strip(part), " ")), Content: true})
			out = append(out, leftBorder+" "+part+strings.Repeat(" ", max(0, width-4-ansi.StringWidth(part)))+" "+rightBorder)
		}
		if row == "" {
			spans = append(spans, ContentSpan{Start: left, End: left, Content: true})
			out = append(out, leftBorder+strings.Repeat(" ", width-2)+rightBorder)
		}
	}
	out = append(out, frames.Border(kind, "bottomLeft", "╰")+frames.Border(kind, "bottom", strings.Repeat("─", width-2))+frames.Border(kind, "bottomRight", "╯"))
	out = frames.Gradient(kind, out, width, themes...)
	if right {
		for i := range out {
			out[i] = strings.Repeat(" ", max(0, available-width)) + out[i]
		}
	}
	spans = append(spans, ContentSpan{})
	return out, spans
}

func isExpanded(id string, opts Options) bool {
	if value, exists := opts.Expanded[id]; exists {
		return value
	}
	return opts.ExpandTools
}

func toolBody(item session.Item, theme config.Theme, opts Options, width int) []string {
	if rows, _, ok := cardLayout(item, theme, opts, width); ok {
		return rows
	}
	if name := visualName(item.ToolName); name == "write" || name == "edit" {
		width = min(width, changeContentWidth+4) // Preserve the existing frame padding.
	}
	expanded := isExpanded(item.ID, opts)
	out := []string{toolCallHeader(item, expanded, theme, width)}
	if !expanded {
		return out
	}
	contentWidth := width
	if width >= 8 {
		contentWidth = width - 4
	}
	detail := toolDetailRows(item, theme, contentWidth, opts.Tools)
	if width >= 8 {
		name := oneLine(item.ToolName)
		if name == "" {
			name = "tool"
		}
		if visualName(item.ToolName) == "codemode" {
			// Its trusted styled title is built separately. Keep the border neutral
			// even on errors; the original error state still colors status/output.
			frameTheme, frameItem := theme, item
			frameTheme.Border = "#71899f"
			frameItem.Error = false
			detail = codemodeFrame(detail, frameItem, frameTheme, width)
		} else {
			cardWidth := width
			if tool := visualName(item.ToolName); tool == "read" || tool == "bash" || tool == "edit" || tool == "write" || extensionPolicy(tool, opts.Tools).Compact || genericTool(tool, opts.Tools) {
				detail, cardWidth = compactBubble(detail, name, width)
			}
			detail = frame(detail, name, cardWidth, "tool", false, width, theme)
		}
	}
	return append(out, detail...)
}

func systemSynopsis(text string) string {
	text = Clean(text)
	for _, prefix := range []string{"Context compacted — earlier messages retained", "Branch summary"} {
		if strings.HasPrefix(text, prefix) {
			label := prefix
			if strings.HasPrefix(prefix, "Context") {
				label = "Context compacted"
			}
			rest := strings.TrimSpace(strings.TrimPrefix(text, prefix))
			// Skip Markdown-only headings rather than spend the row on 'Summary'.
			for _, line := range strings.Split(rest, "\n") {
				line = strings.TrimSpace(line)
				if strings.HasPrefix(line, "#") || line == "" {
					continue
				}
				return label + " · " + oneLine(line)
			}
			return label
		}
	}
	return oneLine(text)
}

func userBubbleWidth(width int) int {
	if width >= 20 {
		return width * 4 / 5
	}
	return width
}

// Transcript displays every visible record. Adjacent assistant text and tools
// share one left-aligned bubble; user messages are right-aligned and narrower.
// Hidden thinking and collapsed tool output remain untouched in the input data.
func Transcript(items []session.Item, theme config.Theme, opts Options) Document {
	opts.activityGroup = toolActivityGroup(items, opts)
	return transcript(items, theme, opts, markdown)
}

func transcript(items []session.Item, theme config.Theme, opts Options, renderMarkdown func(string, int, config.Theme, bool) []string) Document {
	if opts.Width <= 0 {
		return Document{}
	}
	width := opts.Width
	assistantTitle := oneLine(opts.AssistantTitle)
	if assistantTitle == "" {
		assistantTitle = "助手"
	}
	messageCount := opts.MessageCount
	for _, item := range items {
		messageCount = max(messageCount, item.MessageIndex)
	}
	items = visibleItems(items, opts)
	// Only a cache miss reaches this renderer. Thaw native layout payloads
	// into the private visible slice before invoking any card providers.
	for i := range items {
		items[i] = items[i].MaterializeLayoutJSON()
	}
	var out []string
	var targets []messageTarget
	var imageLinks []ImageLink
	var activityRows []int
	var blocks []Block
	var content []ContentSpan
	var sectionContent []ContentSpan
	appendSection := func(rows []string, sectionBlocks []Block) {
		if len(rows) == 0 {
			return
		}
		offset := len(out)
		if sectionContent == nil {
			for _, row := range rows {
				sectionContent = append(sectionContent, ContentSpan{End: ansi.StringWidth(strings.TrimRight(ansi.Strip(row), " ")), Content: true})
			}
		}
		content = append(content, sectionContent...)
		sectionContent = nil
		out = append(out, rows...)
		for _, b := range sectionBlocks {
			b.Start += offset
			b.End += offset
			blocks = append(blocks, b)
		}
	}
	for i := 0; i < len(items); {
		item := items[i]
		if item.Role == "assistant" || item.Role == "tool" || item.Role == "toolResult" || item.Role == "thinking" {
			start := i
			inner := max(1, width-4)
			var body []string
			var bodyTargets []messageTarget
			var group []Block
			activityRow := -1
			afterToolGroup := false
			appendTool := func(it session.Item, available, indent int, childOpts Options) {
				rows, childBlocks := toolLayout(it, theme, childOpts, available)
				offset := len(body)
				for _, row := range rows {
					body = append(body, strings.Repeat(" ", indent)+row)
				}
				for _, b := range childBlocks {
					b.Start += offset
					b.End += offset
					group = append(group, b)
				}
			}
			for i < len(items) {
				it := items[i]
				if it.Role != "assistant" && it.Role != "tool" && it.Role != "toolResult" && it.Role != "thinking" {
					break
				}
				i++
				var rows []string
				tool := it.Role == "tool" || it.Role == "toolResult"
				if tool {
					end := i
					for end < len(items) && (items[end].Role == "tool" || items[end].Role == "toolResult") {
						end++
					}
					run := items[i-1 : end]
					id := "tool-group:" + it.ID
					expanded := isExpanded(id, opts)
					activity := id == opts.activityGroup
					if len(body) > 0 && strings.TrimSpace(ansi.Strip(body[len(body)-1])) != "" {
						body = append(body, "")
					}
					start := len(body)
					body = append(body, toolGroupHeader(run, expanded, theme, inner, activity))
					index := 0
					if !expanded {
						for _, child := range run {
							index = max(index, child.MessageIndex)
						}
					}
					group = append(group, Block{ID: id, Role: "toolGroup", MessageIndex: index, Start: start, End: start + 1, Foldable: true, Expanded: expanded})
					if expanded {
						for position, child := range run {
							childOpts := opts
							if _, explicit := opts.Expanded[child.ID]; activity && toolActivityDefaultExpanded(child, opts.Tools) && !explicit {
								childOpts.Expanded = maps.Clone(opts.Expanded)
								if childOpts.Expanded == nil {
									childOpts.Expanded = map[string]bool{}
								}
								childOpts.Expanded[child.ID] = position >= len(run)-3
							}
							indent := min(2, max(0, inner-1))
							appendTool(child, inner-indent, indent, childOpts)
						}
					}
					if activity {
						activityRow = start
						if !expanded {
							rows, activityBlocks := toolActivityLayout(run, theme, opts, inner)
							for _, block := range activityBlocks {
								block.Start += len(body)
								block.End += len(body)
								group = append(group, block)
							}
							body = append(body, rows...)
						}
					}
					afterToolGroup = true
					i = end
					continue
				} else {
					thinking := it.Thinking
					if it.Role == "thinking" {
						thinking = it.Text
					}
					if opts.ShowThinking && thinking != "" {
						// Every row is wrapped here: block and link offsets below are
						// fixed before framing, which must not split rows again.
						for _, r := range wrap("thinking", inner) {
							rows = append(rows, paint(r, theme.Thinking))
						}
						for _, r := range wrap(Clean(thinking), inner) {
							rows = append(rows, paint(r, theme.Thinking))
						}
					}
					if it.Role != "thinking" {
						if len(rows) > 0 && it.Text != "" {
							rows = append(rows, "")
						}
						md, links := messageRows(it.Text, renderMarkdown(it.Text, inner, theme, false))
						offset := len(body) + len(rows)
						if afterToolGroup {
							offset++
						}
						bodyTargets = appendMessageTargets(bodyTargets, links, offset, 0)
						rows = append(rows, md...)
					}
					if it.Error {
						for _, r := range wrap("Response ended with an error", inner) {
							rows = append(rows, paint(r, theme.Error))
						}
					}
				}
				if len(rows) == 0 {
					continue
				}
				// Separate the whole tool group from following prose, never its
				// header from its children.
				if afterToolGroup {
					body = append(body, "")
				}
				afterToolGroup = false
				start := len(body)
				body = append(body, rows...)
				group = append(group, Block{ID: it.ID, Role: it.Role, MessageIndex: it.MessageIndex, Start: start, End: len(body), Foldable: tool, Expanded: tool && isExpanded(it.ID, opts)})
			}
			if len(body) > 0 {
				row, cell := len(out), 0
				if width >= 8 {
					row, cell = row+1, 2
					var bubbleWidth int
					title := "󰧑 " + assistantTitle
					for n := i - 1; n >= start; n-- {
						if stats := opts.AssistantStats[items[n].ID]; stats != "" {
							title += " · " + oneLine(stats)
							break
						}
					}
					body, bubbleWidth = compactBubble(body, title, width)
					body, sectionContent = frameContent(body, title, bubbleWidth, "assistant", false, width, theme)
					if activityRow >= 0 {
						activityRow++
					}
					for n := range group {
						group[n].Start++
						group[n].End++
					}
				}
				if activityRow >= 0 {
					activityRows = append(activityRows, len(out)+activityRow)
				}
				targets = appendMessageTargets(targets, bodyTargets, row, cell)
				appendSection(body, group)
			}
			continue
		}
		i++
		if item.Role == "user" {
			bubbleWidth := userBubbleWidth(width)
			body, bodyTargets := messageRows(item.Text, renderMarkdown(item.Text, max(1, bubbleWidth-4), theme, true))
			if len(body) == 0 {
				continue
			}
			row, cell := len(out), 0
			if width >= 8 {
				title := " 你"
				body, bubbleWidth = compactBubble(body, title, bubbleWidth)
				body, sectionContent = frameContent(body, title, bubbleWidth, "user", true, width, theme)
				row, cell = row+1, width-bubbleWidth+2
			}
			targets = appendMessageTargets(targets, bodyTargets, row, cell)
			var links []ImageLink
			body, links = imageRows(body, item.ID, len(item.Images), len(out))
			imageLinks = append(imageLinks, links...)
			appendSection(body, []Block{{ID: item.ID, Role: item.Role, MessageIndex: item.MessageIndex, Start: 0, End: len(body)}})
		} else if item.Role == "system" || item.Role == "compaction" || item.Role == "branch_summary" {
			body := systemRows(item, max(1, width-4), theme)
			if width >= 8 {
				var bubbleWidth int
				title := " system"
				body, bubbleWidth = compactBubble(body, title, width)
				body, sectionContent = frameContent(body, title, bubbleWidth, "system", false, width, theme)
			} else {
				body = systemRows(item, width, theme)
			}
			appendSection(body, []Block{{ID: item.ID, Role: item.Role, MessageIndex: item.MessageIndex, Start: 0, End: len(body)}})
		} else {
			title := oneLine(item.Role)
			if title == "" {
				title = "notice"
			}
			body := wrap(paint("─ "+title+" ─", theme.Muted), width)
			body = append(body, wrap(Clean(item.Text), width)...)
			appendSection(body, []Block{{ID: item.ID, Role: item.Role, MessageIndex: item.MessageIndex, Start: 0, End: len(body)}})
		}
	}
	return Document{messageTargets: targets, ActivityRows: activityRows, DocumentRows: RowsWithSpans(out, content), Blocks: blocks, ImageLinks: imageLinks, MessageCount: messageCount}
}
