package hub

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

type semanticEngine struct {
	store  *store
	client *http.Client
	config Config

	healthMu        sync.Mutex
	healthChecked   time.Time
	healthAvailable bool
}

func (s *semanticEngine) health(ctx context.Context) bool {
	if !s.config.OllamaEnabled {
		return false
	}
	s.healthMu.Lock()
	defer s.healthMu.Unlock()
	now := time.Now()
	if now.Sub(s.healthChecked) < 15*time.Second {
		return s.healthAvailable
	}
	s.healthAvailable = s.call(ctx, min(2500*time.Millisecond, s.config.OllamaTimeout), "/api/tags", nil, nil)
	s.healthChecked = now
	return s.healthAvailable
}

func (s *semanticEngine) call(ctx context.Context, timeout time.Duration, path string, input, output any) bool {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	method := http.MethodGet
	var body io.Reader
	if input != nil {
		payload, err := json.Marshal(input)
		if err != nil {
			return false
		}
		body = bytes.NewReader(payload)
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, s.config.OllamaURL+path, body)
	if err != nil {
		return false
	}
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := s.client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return false
	}
	if output == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
		return true
	}
	return json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(output) == nil
}

func (s *semanticEngine) embed(ctx context.Context, text string) []float64 {
	if !s.config.OllamaEnabled {
		return nil
	}
	text = prefix(text, 6000)
	var data struct {
		Embeddings [][]float64
		Embedding  []float64
	}
	if s.call(ctx, s.config.OllamaTimeout, "/api/embed", map[string]string{
		"model": s.config.OllamaEmbedModel, "input": text,
	}, &data) {
		if len(data.Embeddings) > 0 && len(data.Embeddings[0]) > 0 {
			return data.Embeddings[0]
		}
		if len(data.Embedding) > 0 {
			return data.Embedding
		}
	}
	legacy := struct{ Embedding []float64 }{}
	if s.call(ctx, s.config.OllamaTimeout, "/api/embeddings", map[string]string{
		"model": s.config.OllamaEmbedModel, "prompt": text,
	}, &legacy) {
		return legacy.Embedding
	}
	return nil
}

func cosine(a, b []float64) float64 {
	if len(a) == 0 || len(a) != len(b) {
		return 0
	}
	var dot, aa, bb float64
	for i := range a {
		dot += a[i] * b[i]
		aa += a[i] * a[i]
		bb += b[i] * b[i]
	}
	if aa == 0 || bb == 0 {
		return 0
	}
	return dot / (math.Sqrt(aa) * math.Sqrt(bb))
}

func (s *semanticEngine) noteEmbedding(ctx context.Context, n note) []float64 {
	hash := sha256.Sum256([]byte(n.Title + "\n" + strings.Join(n.Tags, ",") + "\n" + n.Body))
	key := hex.EncodeToString(hash[:])
	var vec []float64
	var cached string
	if s.store.db.QueryRowContext(ctx, `SELECT vector_json FROM note_embeddings WHERE note_id=? AND model=? AND content_hash=?`,
		n.ID, s.config.OllamaEmbedModel, key).Scan(&cached) == nil && json.Unmarshal([]byte(cached), &vec) == nil && len(vec) > 0 {
		return vec
	}
	vec = s.embed(ctx, n.Title+"\n"+strings.Join(n.Tags, " ")+"\n"+n.Body)
	if len(vec) > 0 {
		payload, err := json.Marshal(vec)
		if err == nil {
			_, _ = s.store.db.ExecContext(ctx, `INSERT INTO note_embeddings(note_id,model,content_hash,vector_json,updated_at)
				VALUES(?,?,?,?,?) ON CONFLICT(note_id) DO UPDATE SET model=excluded.model,content_hash=excluded.content_hash,
				vector_json=excluded.vector_json,updated_at=excluded.updated_at`, n.ID, s.config.OllamaEmbedModel, key, string(payload), timestamp())
		}
	}
	return vec
}

type searchResponse struct {
	Query    string      `json:"query"`
	Mode     string      `json:"modeUsed"`
	Status   string      `json:"semanticStatus"`
	Fallback bool        `json:"fallback"`
	Hits     []searchHit `json:"hits"`
}

func (s *semanticEngine) search(ctx context.Context, a actor, query, mode, notebookID, tag string, limit int) (searchResponse, error) {
	hits, err := s.store.searchFTS(ctx, a, query, notebookID, tag, limit*2)
	result := searchResponse{Query: query, Mode: "fts", Status: "disabled", Hits: hits[:min(limit, len(hits))]}
	if err != nil {
		return result, err
	}
	if s.config.OllamaEnabled {
		result.Status = "ok"
	}
	if mode == "fts" || strings.TrimSpace(query) == "" {
		return result, nil
	}
	result.Fallback = true
	if !s.config.OllamaEnabled {
		return result, nil
	}
	vector := s.embed(ctx, query)
	if len(vector) == 0 {
		result.Status = "unavailable"
		return result, nil
	}
	candidates, err := s.store.searchFTS(ctx, a, "", notebookID, tag, 120)
	if err != nil {
		return result, err
	}
	type scored struct {
		n          note
		similarity float64
	}
	matched := make([]scored, 0, len(candidates))
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		n := candidate.Note
		if value := cosine(vector, s.noteEmbedding(ctx, n)); value > 0.25 {
			matched = append(matched, scored{n, value})
		}
	}
	slices.SortStableFunc(matched, func(a, b scored) int {
		if a.similarity > b.similarity {
			return -1
		}
		if a.similarity < b.similarity {
			return 1
		}
		return 0
	})
	joined := make([]searchHit, 0, len(hits)+len(matched))
	indices := make(map[string]int, len(hits))
	if mode != "semantic" {
		for rank, hit := range hits {
			hit.Score = 1.0 / float64(41+rank)
			indices[hit.Note.ID] = len(joined)
			joined = append(joined, hit)
		}
	}
	for rank, candidate := range matched[:min(limit*2, len(matched))] {
		rankScore := (0.6 + 0.4*candidate.similarity) / float64(41+rank)
		if index, ok := indices[candidate.n.ID]; ok {
			joined[index].Score += rankScore
			joined[index].MatchedBy = append(joined[index].MatchedBy, "semantic")
		} else {
			joined = append(joined, searchHit{Note: candidate.n, Score: rankScore, Snippet: prefix(candidate.n.Body, 180), MatchedBy: []string{"semantic"}})
		}
	}
	slices.SortStableFunc(joined, func(a, b searchHit) int {
		if a.Score > b.Score {
			return -1
		}
		if a.Score < b.Score {
			return 1
		}
		return 0
	})
	result.Hits = joined[:min(limit, len(joined))]
	for i := range result.Hits {
		result.Hits[i].Score = math.Round(result.Hits[i].Score*1e4) / 1e4
	}
	result.Mode, result.Fallback = mode, false
	return result, nil
}

type citation struct {
	NoteID  string `json:"noteId"`
	Title   string `json:"title"`
	Excerpt string `json:"excerpt"`
}

type askResponse struct {
	Question  string     `json:"question"`
	Answer    string     `json:"answer"`
	Mode      string     `json:"mode"`
	Available bool       `json:"ollamaAvailable"`
	Model     string     `json:"model,omitempty"`
	Citations []citation `json:"citations"`
}

func (s *semanticEngine) ask(ctx context.Context, a actor, question string) (askResponse, error) {
	result := askResponse{Question: question, Mode: "extractive-fallback", Citations: []citation{}}
	search, err := s.search(ctx, a, question, "hybrid", "", "", 5)
	if err != nil {
		return result, err
	}
	var contextBlock, summary []string
	for i, h := range search.Hits {
		n := h.Note
		excerpt := prefix(strings.NewReplacer("<mark>", "", "</mark>", "").Replace(h.Snippet), 220)
		result.Citations = append(result.Citations, citation{NoteID: n.ID, Title: n.Title, Excerpt: excerpt})
		tags := strings.Join(n.Tags, ", ")
		if tags == "" {
			tags = "nenhuma"
		}
		contextBlock = append(contextBlock, fmt.Sprintf("[%d] Título: %s\nTags: %s\nConteúdo:\n%s", i+1, n.Title, tags, prefix(n.Body, 1400)))
		summary = append(summary, "• **[["+n.Title+"]]**: "+excerpt)
	}
	if len(result.Citations) == 0 {
		result.Answer = "Não encontrei notas relacionadas a essa pergunta no seu Caderno. Tente outros termos ou crie uma nota nova."
		result.Available = s.health(ctx)
		return result, nil
	}
	result.Answer = "Ollama local indisponível no momento — exibindo os trechos mais relevantes encontrados via FTS5:\n\n" + strings.Join(summary, "\n")
	if !s.config.OllamaEnabled {
		return result, nil
	}
	payload := map[string]any{"model": s.config.OllamaChatModel, "stream": false, "messages": []map[string]string{
		{"role": "system", "content": "Você é o assistente privado do Caderno. Responda em português de forma objetiva usando APENAS as notas fornecidas no contexto. Cite os títulos das notas entre [[colchetes]]. Se algo não estiver nas notas, diga claramente."},
		{"role": "user", "content": "Contexto das minhas notas:\n\n" + strings.Join(contextBlock, "\n\n---\n\n") + "\n\nPergunta: " + question},
	}}
	var data struct{ Message struct{ Content string } }
	if s.call(ctx, max(15*time.Second, s.config.OllamaTimeout), "/api/chat", payload, &data) {
		if answer := strings.TrimSpace(data.Message.Content); answer != "" {
			result.Mode, result.Answer, result.Available, result.Model = "ollama-rag", answer, true, s.config.OllamaChatModel
		}
	}
	return result, nil
}

func (h *handler) ask(w http.ResponseWriter, r *http.Request, a actor) error {
	var payload struct {
		Question string `json:"question"`
	}
	if !readJSON(w, r, h.bodyLimit, &payload) {
		return nil
	}
	question := strings.TrimSpace(payload.Question)
	if question == "" {
		writeJSON(w, 400, map[string]any{"error": "invalid_input", "message": "Pergunta obrigatória"})
		return nil
	}
	reply, err := h.semantic.ask(r.Context(), a, question)
	if err == nil {
		writeJSON(w, 200, reply)
	}
	return err
}
