package opcatalog

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// templatesJSON holds the operations that take a few narrow arguments: per operation the capability it runs under, the rule of each argument
// and the hub-made script with @@name@@ where a value goes (opTemplates in apps/hub-api src/server-ops/template-ops.ts generates this file and
// the hub's test holds it to the builders). A value is put in only after it met its rule HERE, and no rule lets a quote, a space or an @ through.
//
//go:embed scripts/templates.json
var templatesJSON []byte

type argRule struct {
	Match string `json:"match"`
	Min   int    `json:"min"`
	Max   int    `json:"max"`
	re    *regexp.Regexp
}

type opTemplate struct {
	Capability string              `json:"capability"`
	Args       map[string]*argRule `json:"args"`
	Script     string              `json:"script"`
}

// TemplateOps are the operations of templates.json, in a stable order.
var TemplateOps = []string{"volume.remove", "cleanup.volume-remove", "container.health", "image.packages", "service.ps", "service.scale", "service.restart", "service.remove", "service.logs", "service.task-container"}

var (
	templatesOnce sync.Once
	templates     map[string]*opTemplate
)

func template(op string) (*opTemplate, bool) {
	templatesOnce.Do(func() { templates = parseTemplates(templatesJSON) })
	t, ok := templates[op]
	return t, ok
}

// parseTemplates reads the file; an operation that is incomplete, or whose rule is not a usable one, is left out (then it is not carried).
func parseTemplates(raw []byte) map[string]*opTemplate {
	var all map[string]*opTemplate
	if err := json.Unmarshal(raw, &all); err != nil {
		return map[string]*opTemplate{}
	}
	for op, t := range all {
		if t == nil || t.Script == "" || t.Capability == "" || !t.ready() {
			delete(all, op)
		}
	}
	return all
}

func (t *opTemplate) ready() bool {
	for key, r := range t.Args {
		if r == nil || !strings.Contains(t.Script, "@@"+key+"@@") {
			return false
		}
		if r.Match == "" {
			if r.Max < r.Min {
				return false
			}
			continue
		}
		re, err := regexp.Compile(r.Match)
		if err != nil || !strings.HasPrefix(r.Match, "^") || !strings.HasSuffix(r.Match, "$") {
			return false
		}
		r.re = re
	}
	return true
}

// version mirrors templateVersion (template-ops.ts): the capability, the rules in the order of their names, and the script.
func (t *opTemplate) version() string {
	keys := make([]string, 0, len(t.Args))
	for k := range t.Args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString(t.Capability + "\n")
	for _, k := range keys {
		r := t.Args[k]
		if r.Match != "" {
			b.WriteString(k + " match " + r.Match + "\n")
		} else {
			b.WriteString(k + " from " + strconv.Itoa(r.Min) + " to " + strconv.Itoa(r.Max) + "\n")
		}
	}
	b.WriteString(t.Script)
	s := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(s[:])[:12]
}

// fill builds the script of one operation from its validated arguments.
func (t *opTemplate) fill(args map[string]string) (string, error) {
	keys := make([]string, 0, len(t.Args))
	for k := range t.Args {
		keys = append(keys, k)
	}
	if err := only(args, keys...); err != nil {
		return "", err
	}
	pairs := make([]string, 0, 2*len(keys))
	for _, k := range keys {
		r := t.Args[k]
		if r.Match == "" {
			if _, err := intIn(args, k, r.Min, r.Max); err != nil {
				return "", err
			}
		} else if !r.re.MatchString(args[k]) {
			return "", fmt.Errorf("argument %q is not of the form this operation takes", k)
		}
		pairs = append(pairs, "@@"+k+"@@", args[k])
	}
	return strings.NewReplacer(pairs...).Replace(t.Script), nil
}
