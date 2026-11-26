package hub

import (
	"testing"

	"github.com/barretodiego/caderno/server-go/internal/pairing"
)

func TestPairingVectorAndMeshOrigin(t *testing.T) {
	code, err := pairing.ComputeVerificationCode("00112233445566778899aabbccddeeff", "0123456789abcdef")
	if err != nil || code != "625877" {
		t.Fatalf("vector: %q, %v", code, err)
	}
	for _, tt := range []struct{ raw, want string }{
		{`{"BackendState":"Running","MagicDNSSuffix":"fixture.ts.net","Self":{"DNSName":"a.fixture.ts.net."}}`, "https://a.fixture.ts.net:8530"},
		{`{"BackendState":"Running","CurrentTailnet":{"MagicDNSSuffix":"mesh.example","MagicDNSEnabled":true},"Self":{"HostName":"a"}}`, "https://a.mesh.example:8530"},
		{`{"BackendState":"Running","CurrentTailnet":{"MagicDNSSuffix":"mesh.example","MagicDNSEnabled":false},"Self":{"HostName":"a"}}`, ""},
	} {
		if got := meshOrigin([]byte(tt.raw)); got != tt.want {
			t.Errorf("meshOrigin(%s)=%q, want %q", tt.raw, got, tt.want)
		}
	}
}
