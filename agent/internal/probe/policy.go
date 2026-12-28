// Package probe answers one question for the hub: can this server reach a public address? It is the agent's side of a monitor that is
// checked from several places. The hub says what to look at, and the rules below hold whatever it says: only public addresses, checked
// after the name was resolved and on every redirect; a small number at a time and per minute; and an answer that holds a status and a
// duration, never anything the other side sent. So the operation is of no use for looking around in the server's own network.
package probe

import (
	"errors"
	"net"
	"net/netip"
)

var (
	errBlocked = errors.New("not a public address")
	errOwn     = errors.New("an address of this server")
)

func prefixes(list ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(list))
	for i, s := range list {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}

// Everything that is not a public address, as in the hub's isPublicIp (apps/hub-api src/common/public-ip.ts).
var notPublic4 = prefixes("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
	"192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "168.63.129.16/32", "224.0.0.0/3")

var (
	globalUnicast6 = netip.MustParsePrefix("2000::/3")
	notPublic6     = prefixes("2001:db8::/32")
	compat6        = netip.MustParsePrefix("::/96")
	nat64          = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour      = netip.MustParsePrefix("2002::/16")
)

// isPublic: an address of the public internet. An IPv4 address inside an IPv6 one is judged as the IPv4 address it stands for.
func isPublic(a netip.Addr) bool {
	if !a.IsValid() || a.Zone() != "" {
		return false
	}
	a = a.Unmap()
	if a.Is4() {
		for _, p := range notPublic4 {
			if p.Contains(a) {
				return false
			}
		}
		return true
	}
	b := a.As16()
	switch {
	case a.IsUnspecified() || a.IsLoopback():
		return false
	case compat6.Contains(a), nat64.Contains(a):
		return isPublic(netip.AddrFrom4([4]byte(b[12:16])))
	case sixToFour.Contains(a):
		return isPublic(netip.AddrFrom4([4]byte(b[2:6])))
	}
	for _, p := range notPublic6 {
		if p.Contains(a) {
			return false
		}
	}
	return globalUnicast6.Contains(a)
}

// allowed says whether to connect to one of these addresses. The whole name is refused when any of them is not public: which one is used is
// not ours to choose. `own` are the addresses the server is reached at from outside. From here they lead past its firewall.
func allowed(addrs []netip.Addr, own []netip.Addr) error {
	mine := append(interfaceAddrs(), own...)
	for _, a := range addrs {
		if !isPublic(a) {
			return errBlocked
		}
	}
	for _, a := range addrs {
		for _, m := range mine {
			if a.Unmap() == m.Unmap() {
				return errOwn
			}
		}
	}
	return nil
}

func interfaceAddrs() []netip.Addr {
	list, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []netip.Addr
	for _, a := range list {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			out = append(out, p.Addr())
		}
	}
	return out
}
