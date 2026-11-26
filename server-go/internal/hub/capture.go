package hub

import (
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
)

var (
	spokenTag   = regexp.MustCompile(`(?i)\b(?:hashtag|tag)\s+([\p{L}\p{N}_-]{2,32})`)
	taskLead    = regexp.MustCompile(`(?i)^(?:lembrar(?:\s+de)?|comprar|fazer|enviar|ligar(?:\s+para)?|agendar|revisar|pagar|marcar|preciso(?:\s+de)?|tenho\s+que|tarefa\s*:?|todo\s*:?|checklist\s*:?)\s+`)
	taskPrefix  = regexp.MustCompile(`(?i)^(?:tarefa\s*:?|todo\s*:?|checklist\s*:?)\s*`)
	checkPrefix = regexp.MustCompile(`^[-*+]\s+\[[ xX]\]\s+`)
	titleTag    = regexp.MustCompile(`#[\p{L}\p{N}_/-]+`)
	titleDue    = regexp.MustCompile(`@\d{4}-\d{2}-\d{2}`)
)

type capturePayload struct {
	Text       *string  `json:"text"`
	Transcript *string  `json:"transcript"`
	Title      *string  `json:"title"`
	NotebookID *string  `json:"notebookId"`
	Tags       []string `json:"tags"`
	AutoTasks  *bool    `json:"autoExtractTasks"`
}

type captureOutput struct {
	Title        string   `json:"-"`
	Body         string   `json:"-"`
	Tags         []string `json:"tags"`
	TasksCount   int      `json:"tasksCount"`
	LinkedTitles []string `json:"linkedTitles"`
}

func parseCapture(payload capturePayload, raw string, isVoice bool, titles []string, now time.Time) captureOutput {
	result := captureOutput{Tags: []string{}, LinkedTitles: []string{}}
	addTag := func(raw string) string {
		tag := normalizeTag(raw)
		if tag != "" && !slices.Contains(result.Tags, tag) {
			result.Tags = append(result.Tags, tag)
		}
		return tag
	}
	for _, tag := range payload.Tags {
		addTag(tag)
	}
	if isVoice {
		addTag("voz")
		addTag("dita")
	} else {
		addTag("rapida")
	}
	raw = spokenTag.ReplaceAllStringFunc(raw, func(match string) string {
		return "#" + addTag(spokenTag.FindStringSubmatch(match)[1])
	})

	var prose, tasks []string
	for _, segment := range captureSegments(raw) {
		switch {
		case checkPrefix.MatchString(segment):
			tasks = append(tasks, segment)
		case value(payload.AutoTasks, true) && taskLead.MatchString(segment):
			clean := strings.TrimSpace(strings.TrimRight(taskPrefix.ReplaceAllString(segment, ""), "."))
			if due := dueDate(clean, now); due != nil && !titleDue.MatchString(clean) {
				clean += " @" + *due
			}
			tasks = append(tasks, "- [ ] "+clean)
		default:
			prose = append(prose, segment)
		}
	}
	title := strings.TrimSpace(value(payload.Title, ""))
	if title == "" {
		switch {
		case len(prose) > 0:
			title = prose[0]
		case len(tasks) > 0:
			title = checkPrefix.ReplaceAllString(tasks[0], "")
		default:
			title = raw
		}
	}
	title = titleDue.ReplaceAllString(titleTag.ReplaceAllString(title, ""), "")
	title = prefix(strings.Join(strings.Fields(title), " "), 72)
	if title == "" {
		title = "Nota " + now.Format(time.DateOnly)
	}

	result.Title = title
	result.TasksCount = len(tasks)
	result.Body = strings.Join(prose, "\n\n")
	if len(tasks) > 0 {
		if len(prose) > 0 {
			result.Body += "\n\n### Tarefas extraídas\n\n"
		}
		result.Body += strings.Join(tasks, "\n")
	}
	slices.Sort(result.Tags)
	slices.SortStableFunc(titles, func(a, b string) int { return len(utf16.Encode([]rune(b))) - len(utf16.Encode([]rune(a))) })
	for _, title := range titles {
		if len(utf16.Encode([]rune(title))) < 4 {
			continue
		}
		link := "[[" + title + "]]"
		if strings.Contains(result.Body, link) {
			result.LinkedTitles = append(result.LinkedTitles, title)
			continue
		}
		matcher := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(title) + `\b`)
		for _, match := range matcher.FindAllStringIndex(result.Body, -1) {
			before, after := result.Body[:match[0]], result.Body[match[1]:]
			if strings.HasSuffix(before, "[[") || strings.HasPrefix(after, "]]") {
				continue
			}
			result.Body = before + link + after
			result.LinkedTitles = append(result.LinkedTitles, title)
			break
		}
	}
	return result
}

func captureSegments(raw string) []string {
	runes := []rune(raw)
	results := []string{}
	add := func(part []rune) {
		if value := strings.TrimSpace(string(part)); value != "" {
			results = append(results, value)
		}
	}
	start := 0
	for i := 0; i < len(runes); i++ {
		switch {
		case runes[i] == '\n':
			add(runes[start:i])
			start = i + 1
		case strings.ContainsRune(";.!?", runes[i]) && i+1 < len(runes) && unicode.IsSpace(runes[i+1]):
			j := i + 1
			for j < len(runes) && unicode.IsSpace(runes[j]) {
				j++
			}
			if runes[i] == ';' {
				add(runes[start:i])
			} else if j < len(runes) && strings.ContainsRune("ABCDEFGHIJKLMNOPQRSTUVWXYZÁÉÍÓÚÂÊÔÃÕÇ", runes[j]) {
				add(runes[start : i+1])
			} else {
				continue
			}
			start = j
			i = j - 1
		}
	}
	add(runes[start:])
	return results
}

func (h *handler) capture(w http.ResponseWriter, r *http.Request, a actor, voice bool) error {
	var payload capturePayload
	if !readJSON(w, r, h.bodyLimit, &payload) {
		return nil
	}
	raw := strings.TrimSpace(value(payload.Text, value(payload.Transcript, "")))
	if raw == "" {
		writeJSON(w, 400, map[string]any{"error": "invalid_input", "message": "Informe 'text' ou 'transcript' para captura"})
		return nil
	}
	ctx := r.Context()
	source, color := "quick-capture", "default"
	if voice {
		source, color = "dita-voice", "amber"
	}
	var n note
	var parsed captureOutput
	err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		clause, args := visibility(a, "n")
		titles, err := collect(ctx, tx, scanString, "SELECT n.title FROM notes n WHERE n.deleted_at IS NULL AND "+clause, args...)
		if err != nil {
			return err
		}
		parsed = parseCapture(payload, raw, voice, titles, time.Now())
		nb, err := getNotebook(ctx, tx, value(payload.NotebookID, "nb_inbox"))
		if errors.Is(err, sql.ErrNoRows) {
			nb, err = getNotebook(ctx, tx, "nb_inbox")
		}
		if err != nil {
			return err
		}
		n, err = createNote(ctx, tx, a, nb, notePatch{Title: &parsed.Title, Body: &parsed.Body, Tags: parsed.Tags, Color: &color}, source, nil)
		if err != nil {
			return err
		}
		return hydrate(ctx, tx, a, &n, true)
	})
	if errors.Is(err, errForbidden) {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	if err != nil {
		return err
	}
	h.events.publish(noteEvent("capture.created", &n, n))
	writeJSON(w, 201, map[string]any{"note": n, "extracted": parsed})
	return nil
}
