# Preferences and Settings

`settings_api.routes` binds authenticated Settings operations to the runtime.
`settings_views.py` owns their wire models. `settings_models.py` keeps the retired
store's table definitions for earlier schema manifests. `general_preferences.py` owns validated composer defaults and
owner-bound instructions. `settings_runtime.py` keeps the older saved-skill
step only for turns that recorded it before it was retired; new turns skip it.

`settings.py` at the runtime root remains process configuration, distinct from
user-facing Settings. `api.py` composes this package's router. Bundled skill
lookup still resolves the same installed resources and source-tree fallback.

No package entrypoint eagerly loads routes, models or Temporal declarations.
Workflow/activity names and payloads retain their existing identities. The
existing Settings, private-instruction, bundled-skill and Temporal capacity
tests exercise these interfaces.
