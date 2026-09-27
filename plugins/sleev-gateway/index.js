// sleev-gateway plugin - OpenCode V2. Manages the Sleev gateway lifecycle.
//
// Lessons (2026-09-07, updated 2026-09-10):
// - The `sleev` CLI was broken by a UTF-8 BOM in Roaming/sleev/config.json
//   ("expected value at line 1 column 1" — serde_json rejects BOM). Fixed by
//   stripping the BOM (backup: config.json.pre_bomfix.bak). NEVER gate on CLI
//   output anyway: signed-in state comes from config.json (auth.signedIn).
// - Start the gateway BINARY directly with --host/--port/--config/--db-path
//   (minimal args — extra log flags correlated with an early exit once).
// - Stale sleeve-gateway.exe zombies (from dead server runs) hold no port but
//   confuse checks: liveness = REAL health below, nothing else.
// - 2026-09-10: gateway went wedged (400 "Could not determine model" on every
//   request, then 401 on caller tokens) while still answering TCP — so isUp
//   MUST validate model resolution, not just socket liveness, and
//   ensureRunning MUST restart (kill + respawn) a wedged instance.

export default {
  id: "sleev-gateway",
  async setup(ctx) {
    const HOST = "127.0.0.1";
    const PORT = 17321;

    const { spawn } = await import("node:child_process");
    const { readFileSync, appendFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");

    const ERR_LOG = join(
      process.env.USERPROFILE || process.env.TEMP || ".",
      ".config", "opencode", "plugins", ".sleev-gateway-errors.log"
    );

    function log(msg) {
      const line = `[${new Date().toISOString()}] ${msg}\n`;
      try { console.error(line.trim()); } catch {}
      try { appendFileSync(ERR_LOG, line); } catch {}
    }

    function baseDir(kind) {
      // APPDATA/LOCALAPPDATA are sometimes unset in service contexts - fall back via USERPROFILE.
      const app = process.env.APPDATA;
      const local = process.env.LOCALAPPDATA;
      const home = process.env.USERPROFILE || "";
      if (kind === "roam") return app || (home ? join(home, "AppData", "Roaming") : "");
      return local || (home ? join(home, "AppData", "Local") : "");
    }

    function sleevFile(...parts) {
      return join(baseDir("roam"), "sleev", ...parts);
    }

    function readJson(p) {
      return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    }

    function isSignedIn() {
      try {
        const cfg = readJson(sleevFile("config.json"));
        return cfg && cfg.auth && cfg.auth.signedIn === true;
      } catch (e) {
        log(`signin-check failed: base=${baseDir("roam")} err=${e?.message}`);
        return false;
      }
    }

    function gatewayBin() {
      try {
        const cfg = readJson(sleevFile("config.json"));
        const p = cfg && cfg.gateway && cfg.gateway.binPath;
        if (p && existsSync(p)) return p;
      } catch {}
      return null;
    }

    async function isListening() {
      const { request } = await import("node:http");
      // Stage 1: TCP liveness (any HTTP response = process alive). This is the
      // REUSE gate: a listening port means some process already owns the
      // gateway, so no other racer may kill+respawn on top of it.
      return new Promise((resolve) => {
        const req = request(`http://${HOST}:${PORT}/`, { method: "GET", timeout: 4000 }, (res) => {
          resolve(true);
          res.resume();
        });
        req.on("error", () => resolve(false));
        req.on("timeout", () => { req.destroy(); resolve(false); });
        req.end();
      });
    }

    async function isUp() {
      if (!(await isListening())) return false;
      // Stage 2: end-to-end chat resolution. A wedged gateway still answers
      // TCP and even serves /v1/models, but 400/401s every chat request —
      // so only a real (minimal, 1-token, non-streaming) completion counts
      // as healthy. Runs only on server start/connected events, not per
      // request, so the probe cost is negligible.
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 20000);
        const r = await fetch(`http://${HOST}:${PORT}/v1/chat/completions`, {
          method: "POST",
          signal: ctl.signal,
          headers: {
            "content-type": "application/json",
            "sleeve-harness": "opencode",
            "sleeve-base-url": "https://hyper.charm.land/v1",
          },
          body: JSON.stringify({
            model: "glm-5.3-flash",
            messages: [{ role: "user", content: "Reply with the single word OK" }],
            stream: false,
            max_tokens: 1,
          }),
        });
        clearTimeout(timer);
        return r.status === 200;
      } catch {
        return false;
      }
    }

    async function killZombies() {
      // Kill only the port HOLDER — sleeve-gateway spawns supervisor/harness
      // twins that correctly DON'T listen; killing them causes restart loops.
      try {
        const { execFile } = await import("node:child_process");
        const nodePid = process.pid;
        await new Promise((resolve) => {
          // windowsHide: plugin-spawned powershell must NEVER flash a console
          // window (background zombie-killer, not a user-facing tool).
          execFile("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
            `$c = Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -First 1; $nodePid = ${nodePid}; if (-not $c) { Write-Output 'SKIP reason=no-listener'; return }; $n = (Get-Process -Id $c -ErrorAction SilentlyContinue).ProcessName; if (-not $n) { $n = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c) -ErrorAction SilentlyContinue).Name }; if (-not $n) { Write-Output ('SKIP pid=' + $c + ' name=<unknown> reason=process-gone'); return }; if (($c -eq $PID) -or ($c -eq $nodePid)) { Write-Output ('SKIP pid=' + $c + ' name=' + $n + ' reason=self-or-caller'); return }; $pp = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $nodePid) -ErrorAction SilentlyContinue).ParentProcessId; if ($pp -and ($c -eq $pp)) { Write-Output ('SKIP pid=' + $c + ' name=' + $n + ' reason=caller-parent'); return }; if ($n -match '^opencode$') { Write-Output ('SKIP pid=' + $c + ' name=' + $n + ' reason=opencode-lifeline'); return }; if (($n -notmatch '^sleeve-gateway$') -and ($n -notmatch '^sleeve-gateway.exe$')) { Write-Output ('SKIP pid=' + $c + ' name=' + $n + ' reason=allowlist-mismatch'); return }; Stop-Process -Id $c -Force; Write-Output ('KILLED pid=' + $c + ' name=' + $n)`
          ], (err, stdout, stderr) => {
            try {
              const out = `${stdout || ""}${stderr || ""}`.trim() || (err ? `exec-error: ${err.message}` : "no-output (no listener or powershell failed silently)");
              log(`killZombies: ${out}`);
            } catch {}
            resolve();
          });
        });
        await new Promise((r) => setTimeout(r, 2000));
      } catch {}
    }

    async function reapTwins() {
      // The gateway binary forks supervisor/harness twins that never listen on
      // PORT, so killZombies() -- which targets only the port holder -- can
      // never see them. That is the leak: one spawn yields N processes and
      // only 1 of them is reclaimable. Reap the rest here.
      //
      // Safety: only processes whose command line carries this plugin's own
      // `--port 17321` marker are touched, so a Sleev desktop app managing a
      // different port is never killed. The port holder is skipped (killZombies
      // owns that), as are our own process and our parent.
      try {
        const { execFile } = await import("node:child_process");
        const nodePid = process.pid;
        await new Promise((resolve) => {
          execFile("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
            `$keep = @(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess); $pp = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + ${nodePid}) -ErrorAction SilentlyContinue).ParentProcessId; $out = @(); foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name='sleeve-gateway.exe'" -ErrorAction SilentlyContinue)) { $procId = $proc.ProcessId; if ($keep -contains $procId) { continue }; if (($procId -eq ${nodePid}) -or ($procId -eq $pp)) { continue }; if (([string]$proc.CommandLine) -notmatch ('--port\\s+' + ${PORT})) { continue }; try { Stop-Process -Id $procId -Force -ErrorAction Stop; $out += ('REAPED pid=' + $procId) } catch {} }; if ($out.Count -eq 0) { Write-Output 'REAP none' } else { Write-Output ($out -join '; ') }`
          ], (err, stdout, stderr) => {
            try {
              const out = `${stdout || ""}${stderr || ""}`.trim() || (err ? `exec-error: ${err.message}` : "no-output");
              log(`reapTwins: ${out}`);
            } catch {}
            resolve();
          });
        });
        await new Promise((r) => setTimeout(r, 500));
      } catch {}
    }

    // OpenCode evaluates this plugin once per server process (and sometimes more
    // than once per process under different entry URLs), and every one of them
    // subscribes to `server.connected`. A per-closure flag therefore cannot
    // serialize the racers -- mirror mimo-bridge.js and keep the flag on a
    // process-global symbol, plus a cooldown so a gateway is condemned or
    // replaced at most once per RESPAWN_COOLDOWN_MS across all of them.
    const stateKey = Symbol.for("opencode.sleev-gateway.state");
    const st = globalThis[stateKey] || (globalThis[stateKey] = { starting: false, lastSpawn: 0 });
    const RESPAWN_COOLDOWN_MS = 5 * 60 * 1000;

    async function ensureRunning() {
      try {
        // Reuse before anything else. A listener that also answers the deep
        // probe is healthy: leave it strictly alone. This is what stops every
        // OpenCode process from racing to kill+respawn one good instance.
        if (await isListening() && (await isUp())) return;
        if (st.starting) return;
        // Replacing or condemning a gateway is destructive and every live
        // OpenCode process walks this path, so elect a single owner per
        // cooldown via the shared process-global timestamp.
        if (Date.now() - st.lastSpawn < RESPAWN_COOLDOWN_MS) return;
        if (!isSignedIn()) {
          log("not signed in (config.json auth.signedIn != true) - sign in, then restart");
          return;
        }

        const bin = gatewayBin();
        if (!bin) { log("gateway binary not found (config.json gateway.binPath)"); return; }

        st.starting = true;
        st.lastSpawn = Date.now();
        // Unhealthy or absent: clear the ENTIRE sleeve-gateway family (port
        // holder plus the forked twins) and start one fresh instance with the
        // minimal known-good arg set.
        await killZombies();
        await reapTwins();
        const child = spawn(bin, [
          "--host", HOST,
          "--port", String(PORT),
          "--config", sleevFile("gateway.json"),
          "--db-path", join(baseDir("local"), "sleev", "sleeve.sqlite"),
        ], { detached: true, stdio: "ignore", windowsHide: true });

        child.on("error", (e) => log(`spawn error: ${e?.message}`));
        child.on("exit", (code, sig) => log(`gateway exited code=${code} signal=${sig}`));
        child.unref();

        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 500));
          if (await isUp()) { log(`gateway ready on http://${HOST}:${PORT}`); return; }
        }
        // Never abandon a detached+unref'd instance on timeout: that is exactly
        // how the pile-up accumulated, one leaked gateway (plus its twins) per
        // timed-out cycle.
        log("gateway did not become healthy within timeout - reaping this instance");
        await killZombies();
        await reapTwins();
      } catch (e) {
        log(`ensureRunning failed: ${e?.message || String(e)}`);
      } finally {
        st.starting = false;
      }
    }

    await ensureRunning();
    // v16.16 crash-proofing: the event subscription below is a forever-loop;
    // if its iterator throws (server shutdown, socket hiccup) it used to be
    // an unhandled rejection = Bun can kill the whole server. Swallow and log.
    ctx.event?.subscribe?.({}).then?.(async (iter) => {
      try {
        for await (const ev of iter) {
          try { if (ev.type === "server.connected") await ensureRunning(); } catch (e) { log(`event handler error: ${e?.message}`); }
        }
      } catch (e) { log(`event iterator ended: ${e?.message}`); }
    }).catch?.((e) => log(`event subscription error: ${e?.message}`));
  },
};
