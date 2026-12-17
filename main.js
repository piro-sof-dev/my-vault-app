import * as kdbxweb from "https://esm.sh/kdbxweb@2.1.1";
import { argon2id } from "https://esm.sh/hash-wasm@4.13.0";
import * as OTPAuth from "https://esm.sh/otpauth@9.6.0";
import { createIcons, icons } from "https://esm.sh/lucide@0.469.0";
import { fetchVaultFromGitHub, uploadVaultToGitHub } from "./github.js";

// Enable Argon2id for KDBX4 files
kdbxweb.CryptoEngine.setArgon2Impl((password, salt, memory, iterations, length, parallelism) => {
  return argon2id({
    password,
    salt,
    parallelism,
    iterations,
    memorySize: memory,
    hashLength: length,
    outputType: "binary",
  });
});

let db = null;
let currentSha = null;
let otpTimer = null;

const $ = (id) => document.getElementById(id);
const refreshIcons = () => createIcons({ icons });
refreshIcons();

// Restore saved non-secret GitHub fields
["gh-owner", "gh-repo", "gh-path"].forEach((id) => {
  const saved = localStorage.getItem(id);
  if (saved) $(id).value = saved;
});

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 2000);
}

function getConfig() {
  const owner = $("gh-owner").value.trim();
  const repo = $("gh-repo").value.trim();
  const path = $("gh-path").value.trim() || "vault.kdbx";
  const token = $("gh-token").value.trim();
  localStorage.setItem("gh-owner", owner);
  localStorage.setItem("gh-repo", repo);
  localStorage.setItem("gh-path", path);
  return { owner, repo, path, token };
}

function getField(entry, key) {
  const v = entry.fields.get(key);
  if (!v) return "";
  return v instanceof kdbxweb.ProtectedValue ? v.getText() : String(v);
}

function makeTotp(raw) {
  if (!raw) return null;
  try {
    return raw.startsWith("otpauth://")
      ? OTPAuth.URI.parse(raw)
      : new OTPAuth.TOTP({ secret: raw.replace(/\s+/g, "") });
  } catch {
    return null;
  }
}

function copyText(text, label = "Copied!") {
  if (!text) return;
  navigator.clipboard.writeText(text).then(() => toast(label));
}

// Password Generator
function generatePassword() {
  const len = Number($("gen-len").value);
  $("gen-len-label").textContent = len;
  let chars = "";
  if ($("gen-upper").checked) chars += "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  if ($("gen-lower").checked) chars += "abcdefghijklmnopqrstuvwxyz";
  if ($("gen-num").checked) chars += "0123456789";
  if ($("gen-sym").checked) chars += "!@#$%^&*()-_=+[]{}?";
  if (!chars) chars = "abcdefghijklmnopqrstuvwxyz";

  const buf = new Uint32Array(len);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < len; i++) out += chars[buf[i] % chars.length];
  $("gen-output").textContent = out;
  return out;
}

["gen-len", "gen-upper", "gen-lower", "gen-num", "gen-sym"].forEach((id) => {
  $(id).addEventListener("input", generatePassword);
});
$("gen-refresh-btn").onclick = generatePassword;
$("gen-copy-btn").onclick = () => copyText($("gen-output").textContent, "Password copied");
$("quick-gen-btn").onclick = () => {
  $("new-pass").value = generatePassword();
  $("new-pass").type = "text";
  toast("Generated password");
};
generatePassword();

// Navigation Tabs
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    ["vault", "otp", "add", "gen"].forEach((t) => {
      $(`tab-${t}`).classList.toggle("hidden", t !== btn.dataset.tab);
    });
  };
});

// Render Vault & 2FA Lists
function renderVault() {
  if (!db) return;
  const query = $("search-input").value.trim().toLowerCase();
  const entries = db.getDefaultGroup().entries;

  const list = $("entries-list");
  list.innerHTML = "";
  const filtered = entries.filter((e) => {
    const t = getField(e, "Title").toLowerCase();
    const u = getField(e, "UserName").toLowerCase();
    return !query || t.includes(query) || u.includes(query);
  });

  if (!filtered.length) {
    list.innerHTML = `<div class="empty">No logins found. Tap <strong>Add</strong> below to create one.</div>`;
  } else {
    for (const entry of filtered) {
      const title = getField(entry, "Title") || "Untitled";
      const user = getField(entry, "UserName");
      const pass = getField(entry, "Password");

      const row = document.createElement("div");
      row.className = "entry";
      row.innerHTML = `
        <div class="entry-left">
          <div class="avatar">${title.charAt(0).toUpperCase()}</div>
          <div class="entry-meta">
            <div class="entry-title"></div>
            <div class="entry-user"></div>
          </div>
        </div>
        <div class="entry-actions">
          <button class="btn-ghost copy-user" title="Copy username"><i data-lucide="user" width="16" height="16"></i></button>
          <button class="btn-ghost copy-pass" title="Copy password"><i data-lucide="copy" width="16" height="16"></i></button>
          <button class="btn-ghost btn-danger del-entry" title="Delete"><i data-lucide="trash-2" width="16" height="16"></i></button>
        </div>
      `;
      row.querySelector(".entry-title").textContent = title;
      row.querySelector(".entry-user").textContent = user || "No username";
      row.querySelector(".copy-user").onclick = () => copyText(user, "Username copied");
      row.querySelector(".copy-pass").onclick = () => copyText(pass, "Password copied");
      row.querySelector(".del-entry").onclick = () => {
        if (confirm(`Delete "${title}"?`)) {
          db.remove(entry);
          renderVault();
          renderOtp();
          toast("Deleted (tap sync to save)");
        }
      };
      list.appendChild(row);
    }
  }
  refreshIcons();
}

function renderOtp() {
  if (!db) return;
  const list = $("otp-list");
  list.innerHTML = "";
  const items = db.getDefaultGroup().entries.filter((e) => getField(e, "otp"));

  if (!items.length) {
    list.innerHTML = `<div class="empty">No 2FA secrets yet. Add an entry with a 2FA secret to see live codes.</div>`;
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  const remain = 30 - (now % 30);
  const pct = (remain / 30) * 100;

  for (const entry of items) {
    const title = getField(entry, "Title") || "Untitled";
    const totp = makeTotp(getField(entry, "otp"));
    const code = totp ? totp.generate() : "INVALID";
    const formatted = code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;

    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
        <div>
          <div style="font-weight:600; font-size:0.9rem; margin-bottom:0.2rem;" class="otp-title"></div>
          <div class="otp-code">${formatted}</div>
        </div>
        <button class="btn-ghost copy-otp" title="Copy code"><i data-lucide="copy" width="18" height="18"></i></button>
      </div>
      <div class="progress"><div style="width:${pct}%"></div></div>
    `;
    card.querySelector(".otp-title").textContent = title;
    card.querySelector(".copy-otp").onclick = () => copyText(code, "2FA code copied");
    list.appendChild(card);
  }
  refreshIcons();
}

$("search-input").addEventListener("input", renderVault);

// Unlock / Create Vault
$("unlock-btn").onclick = async () => {
  const cfg = getConfig();
  const pw = $("master-password").value;
  if (!cfg.owner || !cfg.repo || !cfg.token || !pw) {
    $("status").textContent = "Fill in all fields to continue.";
    return;
  }
  $("status").textContent = "Connecting to GitHub...";
  try {
    const creds = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(pw));
    const remote = await fetchVaultFromGitHub(cfg);
    if (remote.exists) {
      $("status").textContent = "Decrypting vault...";
      db = await kdbxweb.Kdbx.load(remote.data, creds);
      currentSha = remote.sha;
    } else {
      $("status").textContent = "Creating new encrypted vault...";
      db = kdbxweb.Kdbx.create(creds, "VaultPass");
      currentSha = null;
    }
    $("master-password").value = "";
    $("auth-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    renderVault();
    renderOtp();
    clearInterval(otpTimer);
    otpTimer = setInterval(renderOtp, 1000);
    toast(remote.exists ? "Vault unlocked" : "New vault ready");
  } catch (err) {
    $("status").textContent = `Error: ${err.message}`;
  }
};

// Add Entry
$("add-btn").onclick = () => {
  const title = $("new-title").value.trim();
  const user = $("new-user").value.trim();
  const pass = $("new-pass").value;
  const otp = $("new-otp").value.trim();
  if (!title) return toast("Title is required");

  const entry = db.createEntry(db.getDefaultGroup());
  entry.fields.set("Title", title);
  entry.fields.set("UserName", user);
  entry.fields.set("Password", kdbxweb.ProtectedValue.fromString(pass));
  if (otp) entry.fields.set("otp", kdbxweb.ProtectedValue.fromString(otp));
  entry.times.update();

  $("new-title").value = "";
  $("new-user").value = "";
  $("new-pass").value = "";
  $("new-otp").value = "";
  renderVault();
  renderOtp();
  document.querySelector('[data-tab="vault"]').click();
  toast("Entry added (tap sync to save)");
};

// Sync to GitHub (with auto-merge on conflict)
$("sync-btn").onclick = async () => {
  const cfg = getConfig();
  try {
    toast("Syncing...");
    const saved = await db.save();
    currentSha = await uploadVaultToGitHub({ ...cfg, arrayBuffer: saved, sha: currentSha });
    toast("Synced to GitHub");
  } catch (err) {
    if (err.message === "CONFLICT") {
      const remote = await fetchVaultFromGitHub(cfg);
      const remoteDb = await kdbxweb.Kdbx.load(remote.data, db.credentials);
      db.merge(remoteDb);
      const merged = await db.save();
      currentSha = await uploadVaultToGitHub({ ...cfg, arrayBuffer: merged, sha: remote.sha });
      renderVault();
      renderOtp();
      toast("Merged & synced");
    } else {
      toast(`Sync failed: ${err.message}`);
    }
  }
};

// Lock Vault
$("lock-btn").onclick = () => {
  clearInterval(otpTimer);
  db = null;
  currentSha = null;
  $("entries-list").innerHTML = "";
  $("otp-list").innerHTML = "";
  $("app-view").classList.add("hidden");
  $("auth-view").classList.remove("hidden");
  $("status").textContent = "Vault locked.";
};
