package scan

import (
	"bufio"
	"encoding/hex"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// collectPorts lists listening TCP sockets from /proc/net/tcp and /proc/net/tcp6 (state 0A). Run with the host network
// namespace these are the HOST's listeners. Process names are not resolved (that would need ptrace rights); the hub
// maps a port to a container or a well-known service itself, and uses the owning account (see Port.User) for native
// services on unusual ports.
func collectPorts(fs rootFS, proc string, errs *[]string) []Port {
	users := passwdUsers(fs)
	byPort := map[int]Port{}
	read := func(file string, v6 bool) {
		f, err := os.Open(filepath.Join(proc, "net", file))
		if err != nil {
			if !os.IsNotExist(err) {
				*errs = append(*errs, "ports:"+file)
			}
			return
		}
		defer f.Close()
		sc := bufio.NewScanner(f)
		first := true
		for sc.Scan() {
			if first {
				first = false
				continue
			}
			fields := strings.Fields(sc.Text())
			if len(fields) < 4 || fields[3] != "0A" {
				continue
			}
			addr, portHex, ok := strings.Cut(fields[1], ":")
			if !ok {
				continue
			}
			p, err := strconv.ParseUint(portHex, 16, 32)
			if err != nil || p == 0 || p > 65535 {
				continue
			}
			scope := scopeOfHex(addr, v6)
			user := ""
			if len(fields) > 7 {
				if uid, err := strconv.Atoi(fields[7]); err == nil {
					user = users[uid]
				}
			}
			prev, seen := byPort[int(p)]
			if !seen || scopeRank[scope] > scopeRank[prev.Scope] {
				byPort[int(p)] = Port{Port: int(p), Proto: "tcp", Scope: scope, User: user}
			} else if prev.User == "" && user != "" && prev.Scope == scope {
				prev.User = user
				byPort[int(p)] = prev
			}
		}
	}
	read("tcp", false)
	read("tcp6", true)
	blocked := ufwBlocks(fs)
	out := make([]Port, 0, len(byPort))
	for _, p := range byPort {
		if blocked != nil && p.Scope != "local" && blocked(p.Port, p.Proto) {
			p.Firewall = "blocked"
		}
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	if len(out) > maxPorts {
		out = out[:maxPorts]
	}
	return out
}

// scopeRank orders the scopes of one port's listeners: the widest one is what the port is.
var scopeRank = map[string]int{"local": 0, "private": 1, "public": 2}

// cgnat is 100.64.0.0/10, the shared address space Tailscale (and carrier NAT) hands out: not reachable from the internet.
var cgnat = &net.IPNet{IP: net.IPv4(100, 64, 0, 0), Mask: net.CIDRMask(10, 32)}

// scopeOfHex says who can reach a listener by its address: "local" for loopback, "private" for one bound to a private, Tailscale
// (100.64/10, fd7a:115c:a1e0::/48 is inside fc00::/7) or link-local address, "public" for every address (0.0.0.0, ::) or a public one.
func scopeOfHex(addr string, v6 bool) string {
	if isLoopbackHex(addr, v6) {
		return "local"
	}
	ip := ipOfHex(addr, v6)
	if ip == nil || ip.IsUnspecified() {
		return "public"
	}
	if ip.IsPrivate() || ip.IsLinkLocalUnicast() || cgnat.Contains(ip) {
		return "private"
	}
	return "public"
}

// ipOfHex decodes /proc's address: 4 bytes (IPv4) or 16 (IPv6), each 32-bit word little-endian. nil when it is not one.
func ipOfHex(addr string, v6 bool) net.IP {
	b, err := hex.DecodeString(addr)
	if err != nil || (!v6 && len(b) != 4) || (v6 && len(b) != 16) {
		return nil
	}
	for i := 0; i+4 <= len(b); i += 4 {
		b[i], b[i+1], b[i+2], b[i+3] = b[i+3], b[i+2], b[i+1], b[i]
	}
	if v6 {
		return net.IP(b)
	}
	return net.IPv4(b[0], b[1], b[2], b[3])
}

// isLoopbackHex: /proc prints an IPv4 address as one little-endian 32-bit hex word and an IPv6 address as four of them.
func isLoopbackHex(addr string, v6 bool) bool {
	if !v6 {
		// 127.x.x.x → last byte (little-endian: the final two hex digits) is 0x7F.
		return len(addr) == 8 && strings.HasSuffix(strings.ToUpper(addr), "7F")
	}
	a := strings.ToUpper(addr)
	switch {
	case a == "00000000000000000000000001000000": // ::1
		return true
	case strings.HasPrefix(a, "0000000000000000FFFF0000") && strings.HasSuffix(a, "7F"): // ::ffff:127.x.x.x
		return true
	}
	return false
}

var accountNameRe = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

// passwdUsers maps uid → account name from the host's /etc/passwd, for every NON-root account with a sane name. Root is left
// out on purpose: a root-owned listener says nothing about what it is.
func passwdUsers(fs rootFS) map[int]string {
	out := map[int]string{}
	b, err := fs.readFile("/etc/passwd")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Split(line, ":")
		if len(f) < 3 || !accountNameRe.MatchString(f[0]) {
			continue
		}
		uid, err := strconv.Atoi(f[2])
		if err != nil || uid <= 0 {
			continue
		}
		if _, dup := out[uid]; !dup {
			out[uid] = f[0]
		}
	}
	return out
}

// ufwBlocks reads ufw's own files and returns whether ufw drops incoming traffic to a port: nil when ufw is off, its default for incoming
// traffic accepts, or its files cannot be read (nothing is claimed then). An allow or limit rule for the port counts as allowed whatever
// its source, so a port reachable from somewhere is never called blocked.
func ufwBlocks(fs rootFS) func(port int, proto string) bool {
	conf, err := fs.readFile("/etc/ufw/ufw.conf")
	if err != nil || !hasSetting(string(conf), "ENABLED", "yes") {
		return nil
	}
	def, err := fs.readFile("/etc/default/ufw")
	if err != nil || !(hasSetting(string(def), "DEFAULT_INPUT_POLICY", "DROP") || hasSetting(string(def), "DEFAULT_INPUT_POLICY", "REJECT")) {
		return nil
	}
	type rule struct {
		proto string
		ports []string
	}
	var allows []rule
	for _, f := range []string{"/etc/ufw/user.rules", "/etc/ufw/user6.rules"} {
		b, err := fs.readFile(f)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(b), "\n") {
			rest, ok := strings.CutPrefix(strings.TrimSpace(line), "### tuple ### ")
			if !ok {
				continue
			}
			fl := strings.Fields(rest) // action proto dport dst sport src [dapp sapp] [direction]
			if len(fl) < 3 || (fl[0] != "allow" && fl[0] != "limit") || fl[len(fl)-1] == "out" {
				continue
			}
			allows = append(allows, rule{proto: fl[1], ports: strings.Split(fl[2], ",")})
		}
	}
	covers := func(spec string, port int) bool {
		if spec == "any" {
			return true
		}
		lo, hi, isRange := strings.Cut(spec, ":")
		a, err := strconv.Atoi(lo)
		if err != nil {
			return false
		}
		if !isRange {
			return a == port
		}
		b, err := strconv.Atoi(hi)
		return err == nil && port >= a && port <= b
	}
	return func(port int, proto string) bool {
		for _, r := range allows {
			if r.proto != "any" && r.proto != proto {
				continue
			}
			for _, spec := range r.ports {
				if covers(spec, port) {
					return false
				}
			}
		}
		return true
	}
}

// hasSetting reports whether a KEY=value file sets key to want (quotes and case of the value ignored).
func hasSetting(text, key, want string) bool {
	for _, line := range strings.Split(text, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok && strings.TrimSpace(k) == key {
			return strings.EqualFold(strings.Trim(strings.TrimSpace(v), `"'`), want)
		}
	}
	return false
}
