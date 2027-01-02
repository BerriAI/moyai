#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <grp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define RUNNER_UID 1000
#define WORKSPACE_GID 1000
#define AGENT_UID 1001
#define AGENT_GID 1001
#define AGENT_HOME "/home/moyai-agent"

#define SUBSCRIPTION_UID 1002
#define SUBSCRIPTION_HOME "/home/moyai-subscription"

#define BROWSER_UID 1003
#define BROWSER_HOME "/home/moyai-browser"

static int live_agent_processes(uid_t uid) {
    DIR *proc = opendir("/proc");
    if (!proc) return -1;
    struct dirent *entry;
    int result = 0;
    while ((entry = readdir(proc))) {
        char *end;
        long pid = strtol(entry->d_name, &end, 10);
        if (*end || pid <= 0 || pid == getpid()) continue;
        char path[64], line[256], state = '?';
        unsigned real = 0, effective = 0, saved = 0;
        snprintf(path, sizeof(path), "/proc/%ld/status", pid);
        FILE *status = fopen(path, "r");
        if (!status) {
            if (errno == ENOENT || errno == ESRCH) continue;
            result = -1;
            break;
        }
        while (fgets(line, sizeof(line), status)) {
            if (sscanf(line, "State: %c", &state) == 1) continue;
            if (sscanf(line, "Uid: %u %u %u", &real, &effective, &saved) == 3) break;
        }
        fclose(status);
        if ((real == uid || effective == uid || saved == uid) &&
            state != 'Z' && state != 'X') {
            result = 1;
            break;
        }
    }
    closedir(proc);
    return result;
}

int main(int argc, char **argv) {
    if (getuid() != RUNNER_UID || geteuid() != 0 || argc < 2) return 1;
    // A personal subscription CLI gets its own UID and home. It can edit the
    // workspace, but neither it nor the agent can read the other's home.
    int subscription = strcmp(argv[1], "subscription") == 0;
    // The agent desktop's browser outlives agent resets, so it has its own UID too.
    int browser = strcmp(argv[1], "browser") == 0;
    if (subscription || browser) {
        argv++;
        argc--;
        if (argc < 2 || (strcmp(argv[1], "exec") && strcmp(argv[1], "stop") && strcmp(argv[1], "reset"))) return 1;
    }
    uid_t uid = subscription ? SUBSCRIPTION_UID : browser ? BROWSER_UID : AGENT_UID;
    gid_t gid = subscription ? SUBSCRIPTION_UID : browser ? BROWSER_UID : AGENT_GID;
    const char *home = subscription ? SUBSCRIPTION_HOME : browser ? BROWSER_HOME : AGENT_HOME;
    const char *user = subscription ? "moyai-subscription" : browser ? "moyai-browser" : "moyai-agent";
    int reset = argc == 2 && strcmp(argv[1], "reset") == 0;
    int stop = argc == 2 && strcmp(argv[1], "stop") == 0;
    int signal_group = argc == 4 && strcmp(argv[1], "signal") == 0;
    int git = argc >= 3 && strcmp(argv[1], "workspace-git") == 0;
    if (!reset && !stop && !signal_group && !git && (argc < 3 || strcmp(argv[1], "exec") != 0 || argv[2][0] != '/')) return 1;
    gid_t groups[] = { WORKSPACE_GID };
    if (setgroups(1, groups) || setresgid(gid, gid, gid) ||
        setresuid(uid, uid, uid) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return 1;
    umask(0002);
    if (signal_group) {
        char *end;
        long group = strtol(argv[2], &end, 10);
        int signal = strcmp(argv[3], "TERM") == 0 ? SIGTERM : strcmp(argv[3], "KILL") == 0 ? SIGKILL : 0;
        if (*end || group < 2 || group > 4194304 || !signal) return 1;
        return kill(-(pid_t)group, signal) && errno != ESRCH;
    }
    if (reset || stop) {
        const struct timespec delay = { .tv_nsec = 20 * 1000 * 1000 };
        for (int attempts = 0; attempts < 250; attempts++) {
            if (kill(-1, SIGKILL) && errno != ESRCH) return 1;
            int live = live_agent_processes(uid);
            if (live < 0) return 1;
            if (!live) {
                if (stop) return 0;
                char *args[] = { "/usr/bin/find", (char *)home, "-xdev", "-mindepth", "1", "-delete", NULL };
                char *env[] = { "PATH=/usr/bin:/bin", NULL };
                execve(args[0], args, env);
                return 1;
            }
            nanosleep(&delay, NULL);
        }
        return 1;
    }
    // The runner needs to reach the browser's profile by path, so only the
    // directories inside that home are private.
    if (browser) {
        home = BROWSER_HOME "/home";
        if (mkdir(home, 0700) && errno != EEXIST) return 1;
    }
    char config[64], data[64], cache[64], state[64];
    snprintf(config, sizeof config, "%s/.config", home);
    snprintf(data, sizeof data, "%s/.local/share", home);
    snprintf(cache, sizeof cache, "%s/.cache", home);
    snprintf(state, sizeof state, "%s/.local/state", home);
    if (setenv("HOME", home, 1) || setenv("USER", user, 1) ||
        setenv("LOGNAME", user, 1) || setenv("XDG_CONFIG_HOME", config, 1) ||
        setenv("XDG_DATA_HOME", data, 1) || setenv("XDG_CACHE_HOME", cache, 1) ||
        setenv("XDG_STATE_HOME", state, 1)) return 1;
    if (subscription) {
        // Codex needs a temporary directory that the CLI itself owns.
        if ((mkdir(SUBSCRIPTION_HOME "/tmp", 0700) && errno != EEXIST) ||
            setenv("TMPDIR", SUBSCRIPTION_HOME "/tmp", 1)) return 1;
    }
    unsetenv("XDG_RUNTIME_DIR");
    if (git) {
        char *cwd = getcwd(NULL, 0);
        if (!cwd || setenv("GIT_CONFIG_COUNT", "1", 1) ||
            setenv("GIT_CONFIG_KEY_0", "safe.directory", 1) || setenv("GIT_CONFIG_VALUE_0", cwd, 1)) return 1;
        free(cwd);
        argv[1] = "/usr/bin/git";
        execv(argv[1], argv + 1);
        return 1;
    }
    execv(argv[2], argv + 2);
    return 1;
}
