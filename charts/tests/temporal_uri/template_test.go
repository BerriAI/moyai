package temporaluri

// CPU-only dependency contract test. Versions match Temporal v1.32.1/go.mod.
// This exercises the actual native Go template functions and lib/pq parser;
// it neither connects to PostgreSQL nor substitutes for live SQL/app evidence.
import (
	"bytes"
	"fmt"
	"net/url"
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

func driverConfig(store sqlConfig) (pq.Config, error) {
	attributes := url.Values{}
	for key, value := range store.ConnectAttributes {
		// buildDSNAttr trims both keys and values before query encoding.
		attributes.Set(strings.TrimSpace(key), strings.TrimSpace(value))
	}
	// Exact URI construction in Temporal v1.32.1:
	// common/persistence/sql/sqlplugin/postgresql/session/session.go, buildDSN().
	// Password goes through QueryEscape; User and DatabaseName are interpolated.
	dsn := fmt.Sprintf("postgres://%s:%s@%s/%s?%s",
		store.User, url.QueryEscape(store.Password), store.ConnectAddr, store.DatabaseName, attributes.Encode())
	return pq.NewConfig(dsn)
}

func TestNativeTemplatePreservesDriverCredentialsAndSchemaIdentity(t *testing.T) {
	cases := []struct{ user, password, database string }{
		{"runtime", "simple", "history"},
		{`runtime "account`, "quote\"\\\n", "history-special db"},
		{"runtime +%/@:é", "quoted \" \\slash\nline +% #é", `history+/@:;"quoted`},
		{`runtime "account+% /@:é`, " \tleading \"quote\" \\slash\n+%#é\n ", " leading and trailing space "},
		{"\truntime\naccount\r", "\t\n ", `history\'"shell$(){}&=[]!`},
		{"运行时", "\n\u00a0é+%#\r\n", "unicode-é-数据库-\u00a0\u2028"},
	}
	for index, test := range cases {
		t.Run(fmt.Sprintf("case-%d", index), func(t *testing.T) {
			for storeIndex, store := range nativeStores(t, test.user, test.password, test.database) {
				cfg, err := driverConfig(store)
				if err != nil {
					// URI errors can contain raw/encoded passwords. Never print err.
					t.Fatal("pinned driver rejected rendered connection settings")
				}
				database := test.database
				if storeIndex == 1 {
					database += "-visibility"
				}
				if cfg.User != test.user || cfg.Password != test.password || cfg.Database != database {
					t.Fatal("pinned driver did not preserve the selected user, password or database")
				}
				if store.DatabaseName != database {
					t.Fatal("schema-version identity must remain the original database name")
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

func TestSchemaToolEmptyPasswordPreservesPGPASSWORD(t *testing.T) {
	// The operator's schema tool uses the same builder with empty SQL_PASSWORD
	// and --pw. No template escaping is needed for this safe example username.
	for index, password := range []string{"synthetic", " \tleading \"quote\" \\slash\n+%#é\n ", "\t\n "} {
		t.Run(fmt.Sprintf("case-%d", index), func(t *testing.T) {
			driverEnvironment(t, password)
			cfg, err := driverConfig(sqlConfig{
				User: "temporal_schema_admin", Password: "",
				ConnectAddr: "sql.example.internal:5544", DatabaseName: "history-special db",
			})
			if err != nil || cfg.Password != password {
				t.Fatal("pinned driver did not preserve the schema tool PGPASSWORD default")
			}
		})
	}
}

func TestPinnedPluginConnectionAttributeTrimsPassword(t *testing.T) {
	password := " \tboundary +%#é\n "
	driverEnvironment(t, password)
	cfg, err := driverConfig(sqlConfig{
		User: "temporal_schema_admin", ConnectAddr: "sql.example.internal:5544", DatabaseName: "history",
		ConnectAttributes: map[string]string{"password": password},
	})
	if err != nil || cfg.Password != strings.TrimSpace(password) || cfg.Password == password {
		t.Fatal("pinned connection-attribute behavior changed; requalify password transport")
	}
}

func TestPinnedPluginDatabaseCompatibilityRestrictionRemainsNecessary(t *testing.T) {
	// Helm rejects these names before deployment because the pinned URI builder
	// cannot preserve them. Encoding DatabaseName would also change the
	// schema_version lookup key; keep the original identity here.
	names := []string{"history?parameter=value", "history#fragment", "history%literal", "history%20encoded", "history\x7fname"}
	for control := byte(0); control < 32; control++ {
		names = append(names, "history"+string(control)+"name")
	}
	for index, database := range names {
		t.Run(fmt.Sprintf("case-%d", index), func(t *testing.T) {
			driverEnvironment(t, "synthetic")
			// Exercise the parser directly: NUL is also unrepresentable in
			// an environment variable, before the native loader even runs.
			store := sqlConfig{User: "runtime", ConnectAddr: "sql.example.internal:5544", DatabaseName: database}
			cfg, err := driverConfig(store)
			if err == nil && cfg.Database == database {
				t.Fatal("pinned upstream behavior changed; requalify the documented compatibility restriction")
			}
		})
	}
}
