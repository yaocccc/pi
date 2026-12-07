package hostui

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/input"
)

func TestQuestionnaireSummaryRejectsUnanswered(t *testing.T) {
	editor := input.New()
	d := &Dialog{Editor: &editor}
	closed := false
	h := DialogHost{Resize: func() {}, Close: func(map[string]any) tea.Cmd { closed = true; return nil }}
	h.OpenQuestionnaire(d, `{"questions":[{"question":"选择语言","label":"语言","options":["Go","TS"],"multiSelect":true},{"question":"选择模式","label":"模式","options":["快","慢"]}],"review":true}`)
	q := d.Questionnaire
	q.Active = 2
	d.Selected = 2
	h.RefreshQuestionnaire(d)
	h.SubmitQuestion(d)
	if q.Active != 0 || closed {
		t.Fatal("summary accepted incomplete answers")
	}
}

func questionnaireHost(overrides map[string][]string, closed *map[string]any) DialogHost {
	defaults := config.DefaultBindings()
	return DialogHost{
		Resize:  func() {},
		Close:   func(v map[string]any) tea.Cmd { *closed = v; return nil },
		Page:    func() (int, int, int) { return 0, 10, 2 },
		Actions: defaults.Actions,
		Match: func(action, chord string) bool {
			if keys, ok := overrides[action]; ok {
				return slices.Contains(keys, config.CanonicalKey(chord))
			}
			return defaults.Match(action, chord)
		},
	}
}

func TestQuestionnaireHonorsDisabledKeys(t *testing.T) {
	var closed map[string]any
	h := questionnaireHost(map[string][]string{"tui.select.confirm": {}, "tui.input.submit": {}, "tui.select.down": {}, "tui.select.pageDown": {}, "tui.select.cancel": {}}, &closed)
	editor := input.New()
	d := &Dialog{Editor: &editor}
	h.OpenQuestionnaire(d, `{"questions":[{"question":"Choice?","options":["A","B"]}]}`)
	q := d.Questionnaire
	for _, k := range []tea.KeyPressMsg{{Code: tea.KeyDown}, {Code: tea.KeyPgDown}, {Code: tea.KeyEnter}, {Code: tea.KeyEsc}} {
		h.QuestionnaireKey(d, k)
	}
	if closed != nil || d.Selected != 0 || q.MessageOffset != 0 || q.Answers[0].Completed {
		t.Fatalf("disabled keys still acted: closed=%v selected=%d offset=%d", closed, d.Selected, q.MessageOffset)
	}
	// The free-form answer editor must not submit through a disabled key either.
	d.Selected = 2
	h.SubmitQuestion(d)
	d.Editor.SetValue("typed")
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyEnter})
	if !q.Input || q.Answers[0].Completed {
		t.Fatal("disabled submit saved the custom answer")
	}
}

func TestQuestionnaireHonorsRemappedKeys(t *testing.T) {
	var closed map[string]any
	h := questionnaireHost(map[string][]string{"tui.select.confirm": {"ctrl+s"}, "tui.input.submit": {"ctrl+s"}, "tui.select.down": {"j"}, "tui.select.up": {"k"}, "tui.select.pageDown": {"ctrl+d"}, "tui.select.cancel": {"ctrl+q"}}, &closed)
	editor := input.New()
	d := &Dialog{Editor: &editor}
	h.OpenQuestionnaire(d, `{"questions":[{"question":"Choice?","options":["A","B"]},{"question":"Other?","options":["C"]}]}`)
	q := d.Questionnaire
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
	if q.MessageOffset == 0 {
		t.Fatal("remapped page down ignored")
	}
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: 'j', Text: "j"})
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyEnter})
	if d.Selected != 1 || q.Answers[0].Completed {
		t.Fatalf("remapped down or default enter mismatch: selected=%d", d.Selected)
	}
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if !q.Answers[0].Completed || q.Answers[0].Answers[0] != "B" {
		t.Fatal("remapped confirm did not submit")
	}
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyEsc})
	if closed != nil {
		t.Fatal("unbound escape cancelled")
	}
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: 'q', Mod: tea.ModCtrl})
	if closed == nil || closed["cancelled"] != true {
		t.Fatal("remapped cancel ignored")
	}
}

func TestQuestionnaireWithoutHostBindingsUsesDefaults(t *testing.T) {
	var closed map[string]any
	editor := input.New()
	d := &Dialog{Editor: &editor}
	h := DialogHost{Resize: func() {}, Close: func(v map[string]any) tea.Cmd { closed = v; return nil }}
	h.OpenQuestionnaire(d, `{"questions":[{"question":"Choice?","options":["A","B"]}]}`)
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyDown})
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyEnter})
	if closed == nil || !strings.Contains(closed["value"].(string), `"B"`) {
		t.Fatalf("default keys failed: %v", closed)
	}
}

func TestQuestionnaireMultiSelectCustomAnswersCanBeRemovedAndReplaced(t *testing.T) {
	var closed map[string]any
	h := questionnaireHost(nil, &closed)
	editor := input.New()
	d := &Dialog{Editor: &editor}
	h.OpenQuestionnaire(d, `{"questions":[{"question":"Pick","options":["Go","TS"],"multiSelect":true}]}`)
	q := d.Questionnaire
	a := &q.Answers[0]
	space := tea.KeyPressMsg{Code: tea.KeySpace}
	addCustom := func(value string) {
		d.Selected = q.inputRow()
		h.QuestionnaireKey(d, space)
		if !q.Input {
			t.Fatal("custom entry row did not open the editor")
		}
		d.Editor.SetValue(value)
		h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyEnter})
	}
	h.QuestionnaireKey(d, space) // check Go
	addCustom("typo")
	if !slices.Equal(a.Answers, []string{"Go", "typo"}) || !slices.Equal(a.CustomAnswers, []string{"typo"}) {
		t.Fatalf("custom answer not added: %+v", a)
	}
	if len(d.Options) != 4 || d.Options[2].Label != "[✓] typo" || d.Options[3].Label != "自己输入…" {
		t.Fatalf("custom answer row missing: %+v", d.Options)
	}
	d.Selected = 2
	h.QuestionnaireKey(d, space) // uncheck the mistaken custom answer
	if !slices.Equal(a.Answers, []string{"Go"}) || len(a.CustomAnswers) != 0 || len(d.Options) != 3 || d.Selected != 2 {
		t.Fatalf("custom answer not removed: %+v options=%+v selected=%d", a, d.Options, d.Selected)
	}
	addCustom("fixed")
	d.Selected = 0
	h.QuestionnaireKey(d, space) // uncheck Go, keep only the replacement
	h.QuestionnaireKey(d, tea.KeyPressMsg{Code: tea.KeyEnter})
	var answer struct {
		Answers []struct {
			Answers, CustomAnswers []string
			WasCustom              bool
		}
	}
	if closed == nil || json.Unmarshal([]byte(closed["value"].(string)), &answer) != nil {
		t.Fatalf("not submitted: %v", closed)
	}
	if got := answer.Answers[0]; !slices.Equal(got.Answers, []string{"fixed"}) || !slices.Equal(got.CustomAnswers, []string{"fixed"}) || !got.WasCustom {
		t.Fatalf("replacement not submitted: %+v", got)
	}
}
