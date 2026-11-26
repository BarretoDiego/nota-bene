package pairing

// IssueLocalDevice registers a device for a caller that has already verified
// the strictly local bootstrap policy. The device is saved before returning
// its bearer token, without changing pending claims.
func (s *Server) IssueLocalDevice(name, platform string) (PairedDevice, string, error) {
	token, err := GenerateDeviceToken()
	if err != nil {
		return PairedDevice{}, "", err
	}
	suffix, err := randomHex(8)
	if err != nil {
		return PairedDevice{}, "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	device := PairedDevice{ID: "dev_" + suffix, Name: cleanText(name, "Local Device", 64), Platform: platform,
		Role: RoleOwner, CreatedAt: formatISO(s.now())}
	next := make([]StoredDevice, len(s.devices)+1)
	copy(next, s.devices)
	next[len(s.devices)] = StoredDevice{PairedDevice: device, TokenHash: SHA256Hex(token)}
	if err := s.store.Save(next); err != nil {
		return PairedDevice{}, "", err
	}
	s.devices = next
	return device, token, nil
}
