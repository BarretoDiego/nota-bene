package hub

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"golang.org/x/text/unicode/norm"
)

var (
	slugInvalid  = regexp.MustCompile(`[^a-z0-9]+`)
	fencedCode   = regexp.MustCompile("(?s)```.*?```")
	wikiLink     = regexp.MustCompile(`\[\[([^\[\]|#\n]+)(?:#[^\[\]|]+)?(?:\|[^\[\]\n]+)?\]\]`)
	inlineTag    = regexp.MustCompile(`(?:^|[\s,(])#([\p{L}\p{N}_/-]{1,48})`)
	taskLine     = regexp.MustCompile(`^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.+)$`)
	lineBreak    = regexp.MustCompile(`\r?\n`)
	isoDue       = regexp.MustCompile(`(?i)(?:@|due:|prazo:|📅\s*)(\d{4}-\d{2}-\d{2})\b`)
	brDue        = regexp.MustCompile(`(?i)(?:@|due:|prazo:)?(\d{2})/(\d{2})/(\d{4})\b`)
	todayDue     = regexp.MustCompile(`\b(hoje|today)\b`)
	tomorrowDue  = regexp.MustCompile(`\b(amanha|tomorrow)\b`)
	highPriority = regexp.MustCompile(`(?i)(?:!alta|!urgente|!p1|!high)\b`)
	lowPriority  = regexp.MustCompile(`(?i)(?:!baixa|!p3|!low)\b`)
)

func slugify(input string) string {
	slug := strings.Trim(slugInvalid.ReplaceAllString(diacriticFreeLower(input), "-"), "-")
	if slug == "" {
		return "nota"
	}
	return slug[:min(64, len(slug))]
}

func diacriticFreeLower(text string) string {
	return strings.ToLower(combiningMarks.ReplaceAllString(norm.NFD.String(text), ""))
}

type metadata struct {
	Tags  []string
	Links []string
	Tasks []task
}

func extractMarkdown(body string, extra []string, now time.Time) metadata {
	m := metadata{Tags: []string{}, Links: []string{}, Tasks: []task{}}
	prose := fencedCode.ReplaceAllString(body, "")
	for _, match := range wikiLink.FindAllStringSubmatch(prose, -1) {
		if title := strings.TrimSpace(match[1]); title != "" && !slices.Contains(m.Links, title) {
			m.Links = append(m.Links, title)
		}
	}
	addTag := func(value string) {
		if tag := normalizeTag(value); tag != "" && !slices.Contains(m.Tags, tag) {
			m.Tags = append(m.Tags, tag)
		}
	}
	for _, value := range extra {
		addTag(value)
	}
	for _, match := range inlineTag.FindAllStringSubmatch(prose, -1) {
		addTag(match[1])
	}
	slices.Sort(m.Tags)
	inFence := false
	for index, line := range lineBreak.Split(body, -1) {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if found := taskLine.FindStringSubmatch(line); found != nil {
			text := strings.TrimSpace(found[4])
			m.Tasks = append(m.Tasks, task{LineIndex: int64(index), Text: text,
				Completed: strings.EqualFold(found[2], "x"), DueDate: dueDate(text, now), Priority: priority(text)})
		}
	}
	return m
}

func dueDate(text string, now time.Time) *string {
	var date string
	if match := isoDue.FindStringSubmatch(text); match != nil {
		date = match[1]
	} else if match := brDue.FindStringSubmatch(text); match != nil {
		date = match[3] + "-" + match[2] + "-" + match[1]
	} else {
		text = diacriticFreeLower(text)
		switch {
		case todayDue.MatchString(text):
			date = now.Format(time.DateOnly)
		case tomorrowDue.MatchString(text):
			date = now.AddDate(0, 0, 1).Format(time.DateOnly)
		default:
			return nil
		}
	}
	return &date
}

func priority(text string) string {
	if highPriority.MatchString(text) {
		return "high"
	}
	if lowPriority.MatchString(text) {
		return "low"
	}
	return "normal"
}

func toggleLine(body string, index int, completed *bool) string {
	lines := lineBreak.Split(body, -1)
	if index < 0 || index >= len(lines) {
		return body
	}
	found := taskLine.FindStringSubmatch(lines[index])
	if found == nil {
		return body
	}
	checked := !strings.EqualFold(found[2], "x")
	if completed != nil {
		checked = *completed
	}
	mark := " "
	if checked {
		mark = "x"
	}
	lines[index] = found[1] + mark + found[3] + found[4]
	return strings.Join(lines, "\n")
}

func relativeNotePath(nb notebook, n note) string {
	hash := sha256.Sum256([]byte(n.ID))
	return filepath.Join(slugify(nb.Slug), slugify(n.Title)+"--"+hex.EncodeToString(hash[:16])+".md")
}

func jsonString(text string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(text)
	return strings.TrimSuffix(buf.String(), "\n")
}

func serializeNote(nb notebook, n note, m metadata) string {
	var buf strings.Builder
	fmt.Fprintf(&buf, "---\nid: %s\ntitle: %s\nnotebook: %s\npinned: %t\narchived: %t\ncolor: %s\nsource: %s\nversion: %d\ncreatedAt: %s\nupdatedAt: %s\n",
		jsonString(n.ID), jsonString(n.Title), jsonString(nb.Slug), n.Pinned, n.Archived, jsonString(n.Color), jsonString(n.Source),
		n.Version, jsonString(n.CreatedAt), jsonString(n.UpdatedAt))
	if n.ConflictOf != nil && *n.ConflictOf != "" {
		fmt.Fprintf(&buf, "conflictOf: %s\n", jsonString(*n.ConflictOf))
	}
	tags := make([]string, len(m.Tags))
	for i, tag := range m.Tags {
		tags[i] = jsonString(tag)
	}
	fmt.Fprintf(&buf, "tags: [%s]\n---\n%s", strings.Join(tags, ", "), n.Body)
	if !strings.HasSuffix(n.Body, "\n") {
		buf.WriteByte('\n')
	}
	return buf.String()
}
