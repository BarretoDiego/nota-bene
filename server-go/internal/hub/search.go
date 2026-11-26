package hub

import (
	"context"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
)

var searchToken = regexp.MustCompile(`[\p{L}\p{N}_-]+`)

const stopWords = " o a os as um uma de do da dos das em no na por para com sem sobre que qual quais como onde quando e ou se eu meu minha meus minhas preciso fazer esta the is are what how about my to for of in on and "

type searchHit struct {
	Note      note     `json:"note"`
	Score     float64  `json:"score"`
	Snippet   string   `json:"snippet"`
	MatchedBy []string `json:"matchedBy"`
}

func (h *handler) search(w http.ResponseWriter, r *http.Request, a actor) error {
	query := r.URL.Query()
	raw := query.Get("q")
	limit, err := optionalInt(query.Get("limit"), 20)
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": "invalid_limit"})
		return nil
	}
	limit = min(max(1, limit), 50)
	hits, err := h.store.searchFTS(r.Context(), a, raw, query.Get("notebookId"), query.Get("tag"), int(limit))
	if err != nil {
		return err
	}
	status := "disabled"
	fallback := query.Get("mode") != "fts" && strings.TrimSpace(raw) != ""
	if h.ollamaEnabled {
		status = "ok"
		if fallback {
			status = "unavailable"
		}
	}
	writeJSON(w, 200, map[string]any{"query": raw, "modeUsed": "fts", "semanticStatus": status,
		"fallback": fallback, "hits": hits})
	return nil
}

func (s *store) searchFTS(ctx context.Context, a actor, raw, notebookID, tag string, limit int) ([]searchHit, error) {
	visible, acl := visibility(a, "n")
	args := make([]any, 0, 2)
	where := []string{"n.deleted_at IS NULL"}
	if notebookID != "" {
		where = append(where, "n.notebook_id=?")
		args = append(args, notebookID)
	}
	if tag != "" {
		where = append(where, "EXISTS (SELECT 1 FROM note_tags t WHERE t.note_id=n.id AND t.tag=?)")
		args = append(args, normalizeTag(tag))
	}
	filter := strings.Join(where, " AND ")
	var hits []searchHit
	var err error
	if strings.TrimSpace(raw) == "" {
		hits, err = collect(ctx, s.db, func(row scanner) (searchHit, error) {
			n, err := scanNote(row)
			return searchHit{Note: n}, err
		}, "SELECT "+noteColumns+" FROM notes n WHERE "+filter+" AND n.archived=0 AND "+visible+
			" ORDER BY n.pinned DESC, n.updated_at DESC LIMIT ?", append(append(args, acl...), limit)...)
	} else {
		expression := searchToken.FindAllString(raw, -1)
		if len(expression) == 0 {
			return []searchHit{}, nil
		}
		run := func(tokens []string, joiner string) ([]searchHit, int, error) {
			quoted := make([]string, len(tokens))
			for i, token := range tokens {
				quoted[i] = `"` + token + `"*`
			}
			type ranked struct {
				searchHit
				Allowed bool
			}
			params := append(slices.Clone(acl), strings.Join(quoted, joiner))
			params = append(append(params, args...), limit*2)
			rows, err := collect(ctx, s.db, func(row scanner) (ranked, error) {
				var item ranked
				n, err := scanNote(extendedScanner{row, []any{&item.Snippet, &item.Allowed}})
				item.Note = n
				return item, err
			}, "SELECT "+noteColumns+`, snippet(notes_fts, 2, '<mark>', '</mark>', '…', 24), (`+visible+`)
				FROM notes_fts JOIN notes n ON n.id=notes_fts.note_id
				WHERE notes_fts MATCH ? AND `+filter+" ORDER BY bm25(notes_fts, 4.0, 1.5, 2.0) ASC LIMIT ?", params...)
			results := make([]searchHit, 0, limit)
			for _, row := range rows {
				if row.Allowed && len(results) < limit {
					results = append(results, row.searchHit)
				}
			}
			return results, len(rows), err
		}
		var rowCount int
		hits, rowCount, err = run(expression, " ")
		if err == nil && rowCount == 0 && len(expression) > 1 {
			keywords := make([]string, 0, len(expression))
			for _, token := range expression {
				if len(utf16.Encode([]rune(token))) >= 2 && !strings.Contains(stopWords, " "+strings.ToLower(token)+" ") {
					keywords = append(keywords, token)
				}
			}
			if len(keywords) == 0 {
				keywords = expression
			}
			hits, _, err = run(keywords, " OR ")
		}
	}
	if err != nil {
		return nil, err
	}
	for i := range hits {
		item := &hits[i]
		if err := hydrate(ctx, s.db, a, &item.Note, false); err != nil {
			return nil, err
		}
		if item.Snippet == "" {
			item.Snippet = prefix(item.Note.Body, 180)
		}
		item.Score = math.Round(1e4/(1+float64(i)*0.25)) / 1e4
		item.MatchedBy = []string{"fts"}
	}
	return hits, nil
}

func prefix(text string, units int) string {
	data := utf16.Encode([]rune(text))
	return string(utf16.Decode(data[:min(units, len(data))]))
}
