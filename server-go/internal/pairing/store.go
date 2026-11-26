package pairing

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// DeviceStore persists paired devices (containing ONLY SHA-256 token hashes, never plaintext tokens).
type DeviceStore interface {
	Load() ([]StoredDevice, error)
	Save(devices []StoredDevice) error
}

// MemoryStore is an in-memory DeviceStore safe for concurrent use.
type MemoryStore struct {
	mu      sync.RWMutex
	devices []StoredDevice
}

// NewMemoryStore creates an empty in-memory DeviceStore.
func NewMemoryStore() *MemoryStore {
	return &MemoryStore{devices: make([]StoredDevice, 0)}
}

// Load returns a copy of all stored devices.
func (s *MemoryStore) Load() ([]StoredDevice, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]StoredDevice, len(s.devices))
	copy(out, s.devices)
	return out, nil
}

// Save replaces the stored devices list.
func (s *MemoryStore) Save(devices []StoredDevice) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]StoredDevice, len(devices))
	copy(cp, devices)
	s.devices = cp
	return nil
}

// JSONFileStore atomically persists devices to a JSON file with mode 0600 (dir 0700),
// matching the canonical TypeScript devices.json format.
type JSONFileStore struct {
	path string
	mu   sync.Mutex
}

type jsonDevicesFile struct {
	Version int            `json:"version"`
	Devices []StoredDevice `json:"devices"`
}

// NewJSONFileStore creates a JSONFileStore backed by path.
func NewJSONFileStore(path string) *JSONFileStore {
	return &JSONFileStore{path: path}
}

// Path returns the backing file path.
func (s *JSONFileStore) Path() string {
	return s.path
}

// Load reads and filters valid device records from the JSON file.
// Missing files return an empty slice without error.
func (s *JSONFileStore) Load() ([]StoredDevice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	data, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return make([]StoredDevice, 0), nil
		}
		return nil, err
	}
	var file jsonDevicesFile
	if err := json.Unmarshal(data, &file); err != nil {
		return make([]StoredDevice, 0), nil
	}
	out := make([]StoredDevice, 0, len(file.Devices))
	for _, d := range file.Devices {
		if d.ID != "" && d.TokenHash != "" && (d.Role == RoleOwner || d.Role == RoleFriend) {
			out = append(out, d)
		}
	}
	return out, nil
}

// Save atomically writes devices to the file via a temporary file + rename, enforcing mode 0600.
func (s *JSONFileStore) Save(devices []StoredDevice) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	if devices == nil {
		devices = make([]StoredDevice, 0)
	}
	payload, err := json.MarshalIndent(jsonDevicesFile{
		Version: 2,
		Devices: devices,
	}, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')

	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	tmp := fmt.Sprintf("%s.%d.%s.tmp", s.path, os.Getpid(), hex.EncodeToString(suffix))
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Chmod(s.path, 0o600); err != nil {
		return err
	}
	return nil
}
