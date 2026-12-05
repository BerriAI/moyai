package temporaluri

// CPU-only template and lib/pq interface tests. Versions match Temporal v1.32.1/go.mod.
// These do not execute Temporal's SQL plugin or schema tool, or authenticate to
// PostgreSQL. Plugin URI compatibility requires the actual pinned integration.
import (
	"bytes"
	"fmt"
	"os"
	"strings"
	"testing"
	"text/template"

	"github.com/Masterminds/sprig/v3"
	"github.com/lib/pq"
	"gopkg.in/yaml.v3"
)

type sqlConfig struct {
	DatabaseName      string            `yaml:"databaseName"`
	User              string            `yaml:"user"`
	Password          string            `yaml:"password"`
	ConnectAddr       string            `yaml:"connectAddr"`
	ConnectAttributes map[string]string `yaml:"connectAttributes"`
}

func driverEnvironment(t *testing.T, password string) {
	t.Helper()
	// Avoid ambient libpq service/password configuration; no provider inputs.
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(key, "PG") {
			t.Setenv(key, "")
		}
	}
	t.Setenv("PGPASSFILE", t.TempDir()+"/absent")
	t.Setenv("PGPASSWORD", password)
}

func nativeStores(t *testing.T, user, password, database string) []sqlConfig {
	t.Helper()
	driverEnvironment(t, password)
	for key, value := range map[string]string{
		"POSTGRES_USER": user,
		"DBNAME":        database, "VISIBILITY_DBNAME": database + "-visibility",
		"POSTGRES_SEEDS": "sql.example.internal", "DB_PORT": "5544",
		"BIND_ON_IP": "0.0.0.0", "TEMPORAL_BROADCAST_ADDRESS": "127.0.0.1",
	} {
		t.Setenv(key, value)
	}
	raw, err := os.ReadFile("../../moyai/files/temporal-postgres.yaml")
	if err != nil {
		t.Fatal("could not read native chart template")
	}
	parsed, err := template.New("native").Funcs(sprig.FuncMap()).Parse(string(raw))
	if err != nil {
		t.Fatal("native template could not be parsed")
	}
	var rendered bytes.Buffer
	if parsed.Execute(&rendered, nil) != nil {
		t.Fatal("native template could not be evaluated")
	}
	var config struct {
		Persistence struct {
			Datastores map[string]struct {
				SQL sqlConfig `yaml:"sql"`
			} `yaml:"datastores"`
		} `yaml:"persistence"`
	}
	if yaml.Unmarshal(rendered.Bytes(), &config) != nil {
		t.Fatal("native YAML could not be decoded")
	}
	return []sqlConfig{config.Persistence.Datastores["default"].SQL, config.Persistence.Datastores["visibility"].SQL}
}

func TestNativeTemplateSQLFields(t *testing.T) {
	cases := []struct{ user, encodedUser, password, database string }{
		{"runtime", "runtime", "simple", "history"},
		{`runtime "account`, "runtime%20%22account", "quote\"\\\n", "history-special db"},
		{"runtime +%/@:é", "runtime%20%2B%25%2F%40%3A%C3%A9", "quoted \" \\slash\nline +% #é", `history+/@:;"quoted`},
		{`runtime "account+% /@:é`, "runtime%20%22account%2B%25%20%2F%40%3A%C3%A9", " \tleading \"quote\" \\slash\n+%#é\n ", " leading and trailing space "},
		{"\truntime\naccount\r", "%09runtime%0Aaccount%0D", "\t\n ", `history\'"shell$(){}&=[]!`},
		{"运行时", "%E8%BF%90%E8%A1%8C%E6%97%B6", "\n\u00a0é+%#\r\n", "unicode-é-数据库-\u00a0\u2028"},
	}
	for index, test := range cases {
		t.Run(fmt.Sprintf("case-%d", index), func(t *testing.T) {
			for storeIndex, store := range nativeStores(t, test.user, test.password, test.database) {
				database := test.database
				if storeIndex == 1 {
					database += "-visibility"
				}
				if store.User != test.encodedUser {
					t.Fatal("native template did not emit the expected percent-encoded username")
				}
				if store.DatabaseName != database {
					t.Fatal("schema-version identity must remain the original database name")
				}
				if store.ConnectAddr != "sql.example.internal:5544" {
					t.Fatal("native template did not preserve the selected host and port")
				}
				if store.Password != "" {
					t.Fatal("userinfo password must remain empty; preserve the PGPASSWORD environment default")
				}
				if _, present := store.ConnectAttributes["password"]; present {
					t.Fatal("connection attributes must not override or trim PGPASSWORD")
				}
			}
		})
	}
}

func TestPQEmptyURIPasswordPreservesPGPASSWORD(t *testing.T) {
	// Exercise lib/pq's public parser with a literal URI, without reproducing
	// Temporal's private URI builder or claiming schema-tool integration.
	for index, password := range []string{
		"synthetic", "quote\"\\\n", "quoted \" \\slash\nline +% #é",
		" \tleading \"quote\" \\slash\n+%#é\n ", "\t\n ", "\n\u00a0é+%#\r\n",
	} {
		t.Run(fmt.Sprintf("case-%d", index), func(t *testing.T) {
			driverEnvironment(t, password)
			cfg, err := pq.NewConfig("postgres://runtime:@sql.example.internal:5544/history")
			if err != nil || cfg.Password != password {
				// Parser errors may contain connection inputs; never print err.
				t.Fatal("lib/pq did not preserve the PGPASSWORD environment default")
			}
		})
	}
}
