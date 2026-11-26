package pairing

import (
	"fmt"
	"math"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	// SecretTTL is the default lifetime of an ephemeral pairing secret (10 minutes).
	SecretTTL = 10 * time.Minute
	// RequestTTL is the default lifetime of a pending pairing claim (2 minutes).
	RequestTTL = 2 * time.Minute
	// MaxClaimsPerSecret is the default maximum number of claim attempts per secret.
	MaxClaimsPerSecret = 5
	// TokenRedeliveryWindow is how long an approved token remains in memory for poll retries.
	TokenRedeliveryWindow = 60 * time.Second
	// DefaultClaimRateLimit is the default max POST /v1/pair/claim requests per minute per IP.
	DefaultClaimRateLimit = 10
	// DefaultPollRateLimit is the default max poll/ack requests per minute per IP.
	DefaultPollRateLimit = 90
)

// ClaimStatus represents the lifecycle state of a pairing claim.
type ClaimStatus string

const (
	ClaimPending  ClaimStatus = "pending"
	ClaimApproved ClaimStatus = "approved"
	ClaimDenied   ClaimStatus = "denied"
	ClaimExpired  ClaimStatus = "expired"
)

// DeviceRole is the authorization role granted to a paired device.
type DeviceRole string

const (
	RoleOwner  DeviceRole = "owner"
	RoleFriend DeviceRole = "friend"
)

// PairedUserInfo describes optional user metadata associated with a paired device.
type PairedUserInfo struct {
	ID          string   `json:"id,omitempty"`
	Username    string   `json:"username,omitempty"`
	DisplayName string   `json:"displayName,omitempty"`
	Scopes      []string `json:"scopes,omitempty"`
}

// PairedDevice is the public representation of a paired device (no token hash).
type PairedDevice struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Platform      string          `json:"platform,omitempty"`
	Role          DeviceRole      `json:"role"`
	User          *PairedUserInfo `json:"user,omitempty"`
	CreatedAt     string          `json:"createdAt"`
	LastSeenAt    string          `json:"lastSeenAt,omitempty"`
	TailnetNodeID string          `json:"tailnetNodeId,omitempty"`
}

// StoredDevice is the persisted representation of a paired device (token stored ONLY as SHA-256 hex).
type StoredDevice struct {
	PairedDevice
	TokenHash string `json:"tokenHash"`
}

// PendingClaimView is returned by GET /v1/admin/pair/pending.
type PendingClaimView struct {
	RequestID string `json:"requestId"`
	Device    string `json:"device"`
	Platform  string `json:"platform,omitempty"`
	Code      string `json:"code"`
	CreatedAt string `json:"createdAt"`
	ExpiresAt string `json:"expiresAt"`
}

// SecretResponse is returned by CreateSecret and POST /v1/admin/pair/secret.
type SecretResponse struct {
	Secret       string `json:"secret"`
	ExpiresAt    string `json:"expiresAt"`
	ExpiresInSec int    `json:"expiresInSec"`
	URI          string `json:"uri,omitempty"`
}

// ClaimInput is the body of POST /v1/pair/claim.
type ClaimInput struct {
	Secret   string `json:"secret"`
	Device   string `json:"device"`
	Platform string `json:"platform"`
	Nonce    string `json:"nonce"`
}

// ClaimResponse is returned by Claim and POST /v1/pair/claim (HTTP 202).
type ClaimResponse struct {
	RequestID    string `json:"requestId"`
	Code         string `json:"code"`
	ExpiresInSec int    `json:"expiresInSec"`
}

// PollResponse is returned by Poll and GET /v1/pair/claim/:id.
type PollResponse struct {
	Status   ClaimStatus     `json:"status"`
	Token    string          `json:"token,omitempty"`
	DeviceID string          `json:"deviceId,omitempty"`
	Role     DeviceRole      `json:"role,omitempty"`
	User     *PairedUserInfo `json:"user,omitempty"`
}

// ApproveOptions configures device role and user metadata on approval.
type ApproveOptions struct {
	Role DeviceRole      `json:"role,omitempty"`
	User *PairedUserInfo `json:"user,omitempty"`
}

// Error represents a domain error mapped to a specific HTTP status code and error code.
type Error struct {
	Code    string
	Message string
	Status  int
}

func (e *Error) Error() string {
	return fmt.Sprintf("%s (%d): %s", e.Code, e.Status, e.Message)
}

// ServerOptions configures a Pairing v2 Server.
type ServerOptions struct {
	// Store persists devices (if nil and DevicesFile != "", a JSONFileStore is created; else MemoryStore).
	Store                 DeviceStore
	DevicesFile           string
	Now                   func() time.Time
	SecretTTL             time.Duration
	RequestTTL            time.Duration
	MaxClaimsPerSecret    int
	TokenRedeliveryWindow time.Duration
}

type activeSecret struct {
	hash      string
	expiresAt time.Time
	claims    int
	used      bool
}

type claimRecord struct {
	id          string
	secretHash  string
	device      string
	platform    string
	code        string
	createdAt   time.Time
	expiresAt   time.Time
	status      ClaimStatus
	token       string
	deviceID    string
	role        DeviceRole
	user        *PairedUserInfo
	deliveredAt *time.Time
}

// Server implements the stateful Pairing v2 protocol (thread-safe).
type Server struct {
	mu            sync.Mutex
	store         DeviceStore
	now           func() time.Time
	secretTTL     time.Duration
	requestTTL    time.Duration
	maxClaims     int
	redeliveryTTL time.Duration

	secret   *activeSecret
	requests map[string]*claimRecord
	reqOrder []string
	devices  []StoredDevice
}

// NewServer creates and initializes a Pairing v2 Server, loading any persisted devices from the store.
func NewServer(opts ServerOptions) (*Server, error) {
	store := opts.Store
	if store == nil {
		if opts.DevicesFile != "" {
			store = NewJSONFileStore(opts.DevicesFile)
		} else {
			store = NewMemoryStore()
		}
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	secretTTL := opts.SecretTTL
	if secretTTL <= 0 {
		secretTTL = SecretTTL
	}
	requestTTL := opts.RequestTTL
	if requestTTL <= 0 {
		requestTTL = RequestTTL
	}
	maxClaims := opts.MaxClaimsPerSecret
	if maxClaims <= 0 {
		maxClaims = MaxClaimsPerSecret
	}
	redelivery := opts.TokenRedeliveryWindow
	if redelivery <= 0 {
		redelivery = TokenRedeliveryWindow
	}

	loaded, err := store.Load()
	if err != nil {
		return nil, err
	}
	if loaded == nil {
		loaded = make([]StoredDevice, 0)
	}

	return &Server{
		store:         store,
		now:           nowFn,
		secretTTL:     secretTTL,
		requestTTL:    requestTTL,
		maxClaims:     maxClaims,
		redeliveryTTL: redelivery,
		requests:      make(map[string]*claimRecord),
		reqOrder:      make([]string, 0),
		devices:       loaded,
	}, nil
}

func formatISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func cleanText(raw, fallback string, maxLen int) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if unicode.Is(unicode.Cc, r) || unicode.Is(unicode.Cf, r) {
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimSpace(b.String())
	if cleaned == "" {
		return fallback
	}
	runes := []rune(cleaned)
	if len(runes) > maxLen {
		return string(runes[:maxLen])
	}
	return cleaned
}

// CreateSecret generates a new single-use ephemeral pairing secret and expires any prior pending claims.
func (s *Server) CreateSecret() (SecretResponse, error) {
	secret, err := GeneratePairSecret()
	if err != nil {
		return SecretResponse{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	for _, r := range s.requests {
		if r.status == ClaimPending {
			r.status = ClaimExpired
		}
	}
	exp := now.Add(s.secretTTL)
	s.secret = &activeSecret{
		hash:      SHA256Hex(secret),
		expiresAt: exp,
		claims:    0,
		used:      false,
	}
	return SecretResponse{
		Secret:       secret,
		ExpiresAt:    formatISO(exp),
		ExpiresInSec: int(math.Round(s.secretTTL.Seconds())),
	}, nil
}

// Pending returns all active pending pairing claims.
func (s *Server) Pending() []PendingClaimView {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweepLocked()
	out := make([]PendingClaimView, 0)
	for _, id := range s.reqOrder {
		r, ok := s.requests[id]
		if !ok || r.status != ClaimPending {
			continue
		}
		out = append(out, PendingClaimView{
			RequestID: r.id,
			Device:    r.device,
			Platform:  r.platform,
			Code:      r.code,
			CreatedAt: formatISO(r.createdAt),
			ExpiresAt: formatISO(r.expiresAt),
		})
	}
	return out
}

// Approve approves a pending claim, persists ONLY the SHA-256 hash of the new device token,
// invalidates the ephemeral secret, and denies any other pending claims for the same secret.
func (s *Server) Approve(requestID string, opts ApproveOptions) (PairedDevice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	r, err := s.pendingOrErrorLocked(requestID)
	if err != nil {
		return PairedDevice{}, err
	}

	role := RoleOwner
	if opts.Role == RoleFriend {
		role = RoleFriend
	}

	token, err := GenerateDeviceToken()
	if err != nil {
		return PairedDevice{}, err
	}
	devID, err := randomHex(8)
	if err != nil {
		return PairedDevice{}, err
	}

	var userCopy *PairedUserInfo
	if opts.User != nil {
		u := *opts.User
		if opts.User.Scopes != nil {
			u.Scopes = append([]string(nil), opts.User.Scopes...)
		}
		userCopy = &u
	}

	stored := StoredDevice{
		PairedDevice: PairedDevice{
			ID:        devID,
			Name:      r.device,
			Platform:  r.platform,
			Role:      role,
			User:      userCopy,
			CreatedAt: formatISO(s.now()),
		},
		TokenHash: SHA256Hex(token),
	}

	nextDevices := make([]StoredDevice, len(s.devices)+1)
	copy(nextDevices, s.devices)
	nextDevices[len(s.devices)] = stored

	if err := s.store.Save(nextDevices); err != nil {
		return PairedDevice{}, &Error{
			Code:    "storage_failed",
			Message: fmt.Sprintf("Failed to persist devices: %v", err),
			Status:  500,
		}
	}
	s.devices = nextDevices

	r.status = ClaimApproved
	r.token = token
	r.deviceID = stored.ID
	r.role = role
	r.user = userCopy

	if s.secret != nil && s.secret.hash == r.secretHash {
		s.secret.used = true
	}
	for _, other := range s.requests {
		if other != r && other.secretHash == r.secretHash && other.status == ClaimPending {
			other.status = ClaimDenied
		}
	}

	return stored.PairedDevice, nil
}

// Deny denies a pending pairing claim.
func (s *Server) Deny(requestID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	r, err := s.pendingOrErrorLocked(requestID)
	if err != nil {
		return err
	}
	r.status = ClaimDenied
	return nil
}

// Devices returns all paired devices without their token hashes.
func (s *Server) Devices() []PairedDevice {
	s.mu.Lock()
	defer s.mu.Unlock()

	out := make([]PairedDevice, 0, len(s.devices))
	for _, d := range s.devices {
		out = append(out, d.PairedDevice)
	}
	return out
}

// Revoke removes a single paired device by ID and persists the updated list.
func (s *Server) Revoke(deviceID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	next := make([]StoredDevice, 0, len(s.devices))
	found := false
	for _, d := range s.devices {
		if d.ID == deviceID {
			found = true
			continue
		}
		next = append(next, d)
	}
	if !found {
		return false, nil
	}
	if err := s.store.Save(next); err != nil {
		return false, &Error{
			Code:    "storage_failed",
			Message: fmt.Sprintf("Failed to persist devices: %v", err),
			Status:  500,
		}
	}
	s.devices = next
	return true, nil
}

// Claim starts a new pairing claim for an active secret and returns the 6-digit verification code.
func (s *Server) Claim(input ClaimInput) (ClaimResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweepLocked()

	secret := strings.ToLower(strings.TrimSpace(input.Secret))
	nonce := strings.ToLower(strings.TrimSpace(input.Nonce))

	if !IsValidSecretHex(secret) {
		return ClaimResponse{}, &Error{
			Code:    "invalid_secret",
			Message: "Invalid pairing secret (expected 32 hex chars).",
			Status:  400,
		}
	}
	if !IsValidNonceHex(nonce) {
		return ClaimResponse{}, &Error{
			Code:    "invalid_nonce",
			Message: "Invalid nonce (expected 16 hex chars).",
			Status:  400,
		}
	}

	active, err := s.secretOrErrorLocked(secret)
	if err != nil {
		return ClaimResponse{}, err
	}
	if active.claims >= s.maxClaims {
		return ClaimResponse{}, &Error{
			Code:    "too_many_claims",
			Message: "Claim limit reached for this QR; generate a new one on the server.",
			Status:  429,
		}
	}
	active.claims++

	now := s.now()
	exp := now.Add(s.requestTTL)
	if active.expiresAt.Before(exp) {
		exp = active.expiresAt
	}

	reqID, err := randomHex(16)
	if err != nil {
		return ClaimResponse{}, err
	}
	code, err := ComputeVerificationCode(secret, nonce)
	if err != nil {
		return ClaimResponse{}, err
	}

	platform := ""
	if strings.TrimSpace(input.Platform) != "" {
		platform = cleanText(input.Platform, "", 32)
	}

	rec := &claimRecord{
		id:         reqID,
		secretHash: active.hash,
		device:     cleanText(input.Device, "Dispositivo", 64),
		platform:   platform,
		code:       code,
		createdAt:  now,
		expiresAt:  exp,
		status:     ClaimPending,
	}
	s.requests[rec.id] = rec
	s.reqOrder = append(s.reqOrder, rec.id)

	expiresInSec := int(math.Ceil(exp.Sub(now).Seconds()))
	if expiresInSec < 1 {
		expiresInSec = 1
	}

	return ClaimResponse{
		RequestID:    rec.id,
		Code:         rec.code,
		ExpiresInSec: expiresInSec,
	}, nil
}

// Poll checks the status of a pairing claim and delivers the token while within the redelivery window.
func (s *Server) Poll(requestID, secret string) (PollResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweepLocked()
	r, ok := s.requests[requestID]
	secHash := SHA256Hex(strings.ToLower(strings.TrimSpace(secret)))
	if !ok || !ConstantTimeHexEquals(r.secretHash, secHash) {
		return PollResponse{}, &Error{
			Code:    "unknown_request",
			Message: "Pairing request not found.",
			Status:  404,
		}
	}

	if r.status == ClaimApproved && r.token != "" {
		now := s.now()
		if r.deliveredAt == nil {
			t := now
			r.deliveredAt = &t
		}
		if now.Sub(*r.deliveredAt) <= s.redeliveryTTL {
			return PollResponse{
				Status:   ClaimApproved,
				Token:    r.token,
				DeviceID: r.deviceID,
				Role:     r.role,
				User:     r.user,
			}, nil
		}
		r.token = ""
	}

	resp := PollResponse{Status: r.status}
	if r.status == ClaimApproved && r.deviceID != "" {
		resp.DeviceID = r.deviceID
		resp.Role = r.role
	}
	return resp, nil
}

// Ack clears the in-memory plaintext token copy once the client has persisted it.
func (s *Server) Ack(requestID, secret string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweepLocked()
	r, ok := s.requests[requestID]
	secHash := SHA256Hex(strings.ToLower(strings.TrimSpace(secret)))
	if !ok || !ConstantTimeHexEquals(r.secretHash, secHash) {
		return &Error{
			Code:    "unknown_request",
			Message: "Pairing request not found.",
			Status:  404,
		}
	}
	r.token = ""
	return nil
}

// AuthenticateToken verifies a Bearer token against persisted SHA-256 hashes in constant time.
func (s *Server) AuthenticateToken(token string) *PairedDevice {
	s.mu.Lock()
	defer s.mu.Unlock()

	if token == "" || len(s.devices) == 0 {
		return nil
	}
	hash := SHA256Hex(token)
	idx := -1
	for i := range s.devices {
		if ConstantTimeHexEquals(s.devices[i].TokenHash, hash) {
			idx = i
			break
		}
	}
	if idx < 0 {
		return nil
	}

	now := s.now()
	nowISO := formatISO(now)
	shouldUpdate := s.devices[idx].LastSeenAt == ""
	if !shouldUpdate {
		if prev, err := time.Parse(time.RFC3339Nano, s.devices[idx].LastSeenAt); err == nil {
			if now.Sub(prev) > 5*time.Minute {
				shouldUpdate = true
			}
		} else {
			shouldUpdate = true
		}
	}
	if shouldUpdate {
		s.devices[idx].LastSeenAt = nowISO
		_ = s.store.Save(s.devices) // best-effort for lastSeenAt
	}

	cp := s.devices[idx].PairedDevice
	return &cp
}

func (s *Server) secretOrErrorLocked(secret string) (*activeSecret, error) {
	if s.secret == nil || !ConstantTimeHexEquals(s.secret.hash, SHA256Hex(secret)) {
		return nil, &Error{
			Code:    "unknown_secret",
			Message: "Unknown pairing QR.",
			Status:  404,
		}
	}
	if s.secret.used {
		return nil, &Error{
			Code:    "secret_used",
			Message: "This QR has already been used; generate a new one.",
			Status:  410,
		}
	}
	if s.now().After(s.secret.expiresAt) {
		return nil, &Error{
			Code:    "secret_expired",
			Message: "This QR has expired; generate a new one.",
			Status:  410,
		}
	}
	return s.secret, nil
}

func (s *Server) pendingOrErrorLocked(requestID string) (*claimRecord, error) {
	s.sweepLocked()
	r, ok := s.requests[requestID]
	if !ok {
		return nil, &Error{
			Code:    "unknown_request",
			Message: "Pairing request not found.",
			Status:  404,
		}
	}
	if r.status != ClaimPending {
		return nil, &Error{
			Code:    "request_closed",
			Message: fmt.Sprintf("Request already closed with state %q.", r.status),
			Status:  409,
		}
	}
	return r, nil
}

func (s *Server) sweepLocked() {
	now := s.now()
	keptOrder := s.reqOrder[:0]
	for _, id := range s.reqOrder {
		r, ok := s.requests[id]
		if !ok {
			continue
		}
		if r.status == ClaimPending && now.After(r.expiresAt) {
			r.status = ClaimExpired
		}
		if now.After(r.expiresAt.Add(s.requestTTL)) {
			delete(s.requests, id)
			continue
		}
		keptOrder = append(keptOrder, id)
	}
	s.reqOrder = keptOrder
}
