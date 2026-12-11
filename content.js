const TARGET_USERS_URL = "https://www.paypal.com/businessmanage/users/";
const SUPABASE_URL = "https://hskkzifamtgoogdtkjic.supabase.co";
const SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_wNkfRMpWvrDvWV6AHgRvRw_ZZipSp-f";

let isPaused = false;
let isLoopRunning = false;
let isLoginSuccess = false;
let loginTimer = null;
let manualWatcherRunning = false;
let lastTypedInviteEmail = "";

function isExtensionValid() {
  try {
    return Boolean(
      typeof chrome !== "undefined" &&
      chrome.runtime &&
      chrome.runtime.id &&
      chrome.storage &&
      chrome.storage.local,
    );
  } catch (_) {
    return false;
  }
}

function cleanupInvalidContext() {
  if (loginTimer) {
    clearInterval(loginTimer);
    loginTimer = null;
  }
  isLoopRunning = false;
  isPaused = false;
  manualWatcherRunning = false;
}

async function safeStorageGet(keys) {
  if (!isExtensionValid()) {
    cleanupInvalidContext();
    return null;
  }
  try {
    return await chrome.storage.local.get(keys);
  } catch (_) {
    cleanupInvalidContext();
    return null;
  }
}

async function safeStorageSet(obj) {
  if (!isExtensionValid()) {
    cleanupInvalidContext();
    return false;
  }
  try {
    await chrome.storage.local.set(obj);
    return true;
  } catch (_) {
    cleanupInvalidContext();
    return false;
  }
}

function getGpuRendererSignal() {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return "";
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    if (!debugInfo) return gl.getParameter(gl.RENDERER) || "";
    return `${gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) || ""}~${gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || ""}`;
  } catch (_) {
    return "";
  }
}

async function getPcFingerprintId() {
  const rawSignals = [
    navigator.platform || "",
    String(navigator.hardwareConcurrency || ""),
    String(navigator.deviceMemory || ""),
    `${screen.width}x${screen.height}x${screen.colorDepth}`,
    Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    getGpuRendererSignal(),
  ].join("||");

  const encoder = new TextEncoder();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(rawSignals),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 28);

  const pcId = `pc_${hex}`;
  await safeStorageSet({ ppDeviceId: pcId });
  return pcId;
}

async function verifyLicenseOnline(licenseKey) {
  const cleanKey = (licenseKey || "").trim().toUpperCase();
  if (!cleanKey) return false;

  const pcId = await getPcFingerprintId();
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/rpc/verify_daily_license`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: SUPABASE_PUBLISHABLE_KEY,
          Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
        },
        body: JSON.stringify({
          p_license_key: cleanKey,
          p_device_id: pcId,
        }),
      },
    );

    if (!res.ok) return false;
    const result = await res.json();
    const isValid = Boolean(result && result.valid);
    const expiresAt = (result && result.expires_at) || "";
    const boundPc = (result && result.bound_machine_id) || "";
    const message =
      (result && result.message) ||
      (isValid ? "Verified & locked to this PC" : "Invalid license");

    if (!isValid || (boundPc && boundPc !== pcId)) {
      await safeStorageSet({
        ppLicenseValid: false,
        ppLicenseMessage:
          boundPc && boundPc !== pcId
            ? "Blocked: Key belongs to another PC"
            : message,
        shouldAutoLogin: false,
        inviteLoopActive: false,
      });
      return false;
    }

    await safeStorageSet({
      ppLicenseValid: true,
      ppLicenseExpiresAt: expiresAt,
      ppBoundPcId: pcId,
      ppLicenseMessage: message,
      ppLicenseLastServerCheck: Date.now(),
    });

    return true;
  } catch (_) {
    return false;
  }
}

async function hasValidLicense() {
  const data = await safeStorageGet([
    "ppLicenseKey",
    "ppLicenseValid",
    "ppLicenseExpiresAt",
    "ppBoundPcId",
    "ppSessionNonce",
    "ppLicenseLastServerCheck",
  ]);
  if (
    !data ||
    !data.ppLicenseValid ||
    !data.ppLicenseKey ||
    !data.ppSessionNonce
  ) {
    return false;
  }

  const currentPc = await getPcFingerprintId();
  if (!data.ppBoundPcId || data.ppBoundPcId !== currentPc) {
    await safeStorageSet({
      ppLicenseValid: false,
      ppLicenseMessage: "Blocked: Key belongs to another PC",
      shouldAutoLogin: false,
      inviteLoopActive: false,
    });
    return false;
  }

  if (data.ppLicenseExpiresAt) {
    const expTime = Date.parse(data.ppLicenseExpiresAt);
    if (!Number.isNaN(expTime) && Date.now() > expTime) {
      await safeStorageSet({
        ppLicenseValid: false,
        ppLicenseMessage: "Daily license expired",
        shouldAutoLogin: false,
        inviteLoopActive: false,
      });
      return false;
    }
  }

  const lastCheck = Number(data.ppLicenseLastServerCheck || 0);
  if (Date.now() - lastCheck > 60 * 1000) {
    return await verifyLicenseOnline(data.ppLicenseKey);
  }

  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setNativeValue(element, value) {
  const valueSetter = Object.getOwnPropertyDescriptor(element, "value")?.set;
  const prototype = Object.getPrototypeOf(element);
  const prototypeValueSetter = Object.getPrototypeOf(prototype).hasOwnProperty(
    "value",
  )
    ? Object.getPrototypeOf(prototype, "value")?.set
    : null;

  if (prototypeValueSetter && valueSetter !== prototypeValueSetter) {
    prototypeValueSetter.call(element, value);
  } else if (valueSetter) {
    valueSetter.call(element, value);
  } else {
    element.value = value;
  }

  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function simulateRealClick(el) {
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  const clientX = rect.left + Math.min(Math.max(rect.width / 2, 4), 24);
  const clientY = rect.top + rect.height / 2;

  const eventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX,
    clientY,
  };

  el.dispatchEvent(
    new PointerEvent("pointerdown", {
      ...eventInit,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
  el.dispatchEvent(new MouseEvent("mousedown", eventInit));
  el.dispatchEvent(
    new PointerEvent("pointerup", {
      ...eventInit,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
  el.dispatchEvent(new MouseEvent("mouseup", eventInit));
  el.dispatchEvent(new MouseEvent("click", eventInit));
  if (typeof el.click === "function") {
    el.click();
  }
}

// ---------------- TOTP 2FA Auto-Fill ----------------
function base32ToBytes(base32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = (base32 || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = "";
  for (let i = 0; i < clean.length; i++) {
    const val = alphabet.indexOf(clean[i]);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, "0");
  }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }
  return bytes;
}

async function generateTotpCode(secret, period = 30, digits = 6) {
  const keyBytes = base32ToBytes(secret);
  if (!keyBytes.length) return "";

  const epochSeconds = Math.floor(Date.now() / 1000);
  const counter = Math.floor(epochSeconds / period);
  const counterBuffer = new ArrayBuffer(8);
  const view = new DataView(counterBuffer);
  view.setUint32(0, Math.floor(counter / 0x100000000), false);
  view.setUint32(4, counter >>> 0, false);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const hmacBuffer = await crypto.subtle.sign("HMAC", cryptoKey, counterBuffer);
  const hmac = new Uint8Array(hmacBuffer);

  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = binary % Math.pow(10, digits);
  return String(otp).padStart(digits, "0");
}

function findTwoFactorInputs() {
  return Array.from(document.querySelectorAll("input")).filter((el) => {
    const type = (el.type || "text").toLowerCase();
    return (
      !el.disabled &&
      !el.readOnly &&
      el.offsetParent !== null &&
      ["text", "tel", "number", "password"].includes(type)
    );
  });
}

function findTwoFactorSubmitButton() {
  const container = document.querySelector("[role='dialog']") || document.body;
  const buttons = Array.from(container.querySelectorAll("button"));
  return buttons.find((btn) => {
    if (btn.disabled || btn.offsetParent === null) return false;
    const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
    return (
      txt.includes("submit") ||
      txt.includes("verify") ||
      txt.includes("continue") ||
      txt.includes("confirm") ||
      txt.includes("next") ||
      txt.includes("log in")
    );
  });
}

async function tryAutoFillTwoFactor(secret) {
  if (!secret || secret.length < 8) return false;
  const code = await generateTotpCode(secret);
  if (!code) return false;

  const inputs = findTwoFactorInputs();
  const singleBoxes = inputs.filter(
    (el) => el.maxLength === 1 || el.getAttribute("maxlength") === "1",
  );

  if (singleBoxes.length >= 6) {
    for (let i = 0; i < 6; i++) {
      const box = singleBoxes[i];
      box.focus();
      box.value = "";
      box.dispatchEvent(
        new KeyboardEvent("keydown", { key: code[i], bubbles: true }),
      );
      setNativeValue(box, code[i]);
      box.dispatchEvent(
        new KeyboardEvent("keyup", { key: code[i], bubbles: true }),
      );
      await sleep(50);
    }
  } else if (inputs.length > 0) {
    inputs[0].focus();
    setNativeValue(inputs[0], code);
  } else {
    return false;
  }

  const submitBtn = findTwoFactorSubmitButton();
  if (submitBtn) {
    setTimeout(() => simulateRealClick(submitBtn), 250);
  }
  return true;
}

// ---------------- Success & Back Report Helpers ----------------
async function recordSuccessMail(email) {
  const clean = (email || "").trim().toLowerCase();
  if (!clean) return;
  const data = await safeStorageGet(["successMails", "backMails"]);
  if (!data) return;
  const successSet = new Set(
    (Array.isArray(data.successMails) ? data.successMails : []).map((m) =>
      m.toLowerCase(),
    ),
  );
  const backSet = new Set(
    (Array.isArray(data.backMails) ? data.backMails : []).map((m) =>
      m.toLowerCase(),
    ),
  );
  successSet.add(clean);
  backSet.delete(clean);
  await safeStorageSet({
    successMails: [...successSet],
    backMails: [...backSet],
  });
}

async function recordBackMail(email) {
  const clean = (email || "").trim().toLowerCase();
  if (!clean) return;
  const data = await safeStorageGet(["successMails", "backMails"]);
  if (!data) return;
  const successList = (
    Array.isArray(data.successMails) ? data.successMails : []
  ).map((m) => m.toLowerCase());
  if (successList.includes(clean)) return;
  const backSet = new Set(
    (Array.isArray(data.backMails) ? data.backMails : []).map((m) =>
      m.toLowerCase(),
    ),
  );
  backSet.add(clean);
  await safeStorageSet({
    backMails: [...backSet],
  });
}

async function removeSentEmailFromStorage(sentEmail) {
  const state = await safeStorageGet(["inviteQueue", "ppInviteEmailsRaw"]);
  if (!state) return [];
  const currentQueue = Array.isArray(state.inviteQueue)
    ? state.inviteQueue
    : [];
  const updatedQueue = currentQueue.filter(
    (item) => item.toLowerCase() !== String(sentEmail).toLowerCase(),
  );

  const remainingSet = new Set(updatedQueue.map((m) => m.toLowerCase()));
  let updatedRaw = "";

  if (
    typeof state.ppInviteEmailsRaw === "string" &&
    state.ppInviteEmailsRaw.trim().length > 0
  ) {
    const lines = state.ppInviteEmailsRaw.split(/\r?\n/);
    const keptLines = lines.filter((line) => {
      const trimmed = line.trim().toLowerCase();
      if (!trimmed) return false;
      const tokens = trimmed.split(/[\s,;]+/).filter(Boolean);
      const hasEmail = tokens.some((t) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t));
      if (!hasEmail) return true;
      return tokens.some((t) => remainingSet.has(t));
    });
    updatedRaw = keptLines.join("\n");
  } else {
    updatedRaw = updatedQueue.join("\n");
  }

  await safeStorageSet({
    inviteQueue: updatedQueue,
    ppInviteEmailsRaw: updatedRaw,
  });

  return updatedQueue;
}

// ---------------- Page & Element Selectors ----------------
function isTwoFactorScreen() {
  const pageText = (document.body.innerText || "").toLowerCase();
  const hasTwoFaHeading =
    pageText.includes("authenticator app") ||
    pageText.includes("verification code") ||
    pageText.includes("security code") ||
    pageText.includes("two-factor");

  const inputs = findTwoFactorInputs();
  const singleBoxes = inputs.filter(
    (el) => el.maxLength === 1 || el.getAttribute("maxlength") === "1",
  );
  return hasTwoFaHeading || singleBoxes.length >= 4;
}

function findAddUserButton() {
  const buttons = Array.from(document.querySelectorAll("button, a"));
  return buttons.find((el) => {
    if (el.disabled || el.offsetParent === null) return false;
    const text = (el.innerText || el.textContent || "").trim().toLowerCase();
    return text === "add user";
  });
}

function isLoggedInUsersPage() {
  const onUsersUrl = window.location.href.startsWith(TARGET_USERS_URL);
  const hasAuthInputs = Boolean(
    document.querySelector("#email") || document.querySelector("#password"),
  );
  const hasAddUserBtn = Boolean(findAddUserButton());
  return onUsersUrl && !hasAuthInputs && !isTwoFactorScreen() && hasAddUserBtn;
}

function findDeveloperClickableTarget() {
  const container = document.querySelector("[role='dialog']") || document.body;

  const interactiveCandidates = Array.from(
    container.querySelectorAll(
      "button, label, [role='radio'], [role='button'], div",
    ),
  ).filter((el) => {
    if (el.offsetParent === null) return false;
    const txt = (el.innerText || "").trim().toLowerCase();
    if (!txt.includes("developer")) return false;
    if (txt.includes("other users")) return false;
    return txt.length >= 9 && txt.length <= 240;
  });

  const card =
    interactiveCandidates.find((el) => {
      const txt = (el.innerText || "").toLowerCase();
      return (
        txt.includes("developer") &&
        txt.includes("paypal apis") &&
        txt.length < 220
      );
    }) || interactiveCandidates[0];

  if (!card) return null;

  const innerInputOrBtn = card.querySelector(
    "input[type='radio'], input[type='checkbox'], button",
  );
  return innerInputOrBtn || card;
}

function findContinueButton() {
  const container = document.querySelector("[role='dialog']") || document.body;
  const buttons = Array.from(container.querySelectorAll("button"));
  return buttons.find((btn) => {
    if (btn.offsetParent === null) return false;
    const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
    return txt === "continue";
  });
}

function findEmailInputInInviteModal() {
  const container = document.querySelector("[role='dialog']") || document.body;
  const inputs = Array.from(container.querySelectorAll("input"));
  return inputs.find((inp) => {
    if (inp.disabled || inp.readOnly || inp.offsetParent === null) return false;
    const placeholder = (inp.getAttribute("placeholder") || "").toLowerCase();
    const ariaLabel = (inp.getAttribute("aria-label") || "").toLowerCase();
    const labelText = (
      inp.labels && inp.labels[0] ? inp.labels[0].innerText : ""
    ).toLowerCase();
    const type = (inp.type || "text").toLowerCase();
    return (
      type === "email" ||
      placeholder.includes("email") ||
      ariaLabel.includes("email") ||
      labelText.includes("email")
    );
  });
}

function findDoneButtonAfterInvite() {
  const buttons = Array.from(
    document.querySelectorAll("button, [role='button']"),
  );
  return buttons.find((btn) => {
    if (btn.disabled || btn.offsetParent === null) return false;
    const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
    return txt === "done" || txt === "ok";
  });
}

function isInvitationSentConfirmationVisible() {
  const text = (document.body.innerText || "").toLowerCase();
  return (
    text.includes("we’ve emailed an invitation") ||
    text.includes("we've emailed an invitation") ||
    text.includes("emailed an invitation to your developer")
  );
}

function closeOpenModalIfAny() {
  const dialog = document.querySelector("[role='dialog']");
  const closeBtn =
    dialog?.querySelector(
      "button[aria-label*='close' i], button[aria-label*='cancel' i]",
    ) || document.querySelector("button[aria-label*='close' i]");
  if (closeBtn) {
    simulateRealClick(closeBtn);
  }
}

async function reopenInviteDeveloperModal() {
  if (!isExtensionValid()) return;
  if (findEmailInputInInviteModal()) return;

  for (let round = 0; round < 3; round++) {
    if (!isExtensionValid()) return;
    if (findEmailInputInInviteModal()) return;

    const addUserBtn = findAddUserButton();
    if (addUserBtn) {
      simulateRealClick(addUserBtn);
      await sleep(350);
    }

    for (let i = 0; i < 20; i++) {
      if (!isExtensionValid()) return;
      if (findEmailInputInInviteModal()) return;

      const devTarget = findDeveloperClickableTarget();
      if (devTarget) {
        simulateRealClick(devTarget);
        await sleep(160);
      }

      const contBtn = findContinueButton();
      if (contBtn && !contBtn.disabled) {
        simulateRealClick(contBtn);
        await sleep(350);
        if (findEmailInputInInviteModal()) return;
      }

      await sleep(140);
    }
  }
}

// ---------------- Auto Done + Auto Re-Open Modal After User Clicks Invite ----------------
function attachManualInviteListeners() {
  if (!isExtensionValid()) return;

  document.addEventListener(
    "input",
    (e) => {
      const target = e.target;
      if (!target || target.tagName !== "INPUT") return;
      const val = (target.value || "").trim();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
        lastTypedInviteEmail = val.toLowerCase();
      }
    },
    true,
  );

  document.addEventListener(
    "click",
    async (e) => {
      if (!isExtensionValid() || isLoopRunning) return;
      if (!(await hasValidLicense())) return;

      const btn = e.target.closest("button, [role='button']");
      if (!btn || btn.offsetParent === null) return;
      const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
      if (txt !== "invite") return;

      const emailInput = findEmailInputInInviteModal();
      const typedFromInput = (emailInput?.value || "").trim().toLowerCase();
      const targetEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedFromInput)
        ? typedFromInput
        : lastTypedInviteEmail;

      if (!targetEmail || manualWatcherRunning) return;
      manualWatcherRunning = true;

      try {
        await updateControlWidgetUI(`Waiting result: ${targetEmail}`);

        let outcome = "back";
        for (let i = 0; i < 80; i++) {
          if (!isExtensionValid()) return;

          const doneBtn = findDoneButtonAfterInvite();
          if (doneBtn) {
            simulateRealClick(doneBtn);
            outcome = "success";
            await sleep(220);
            if (findDoneButtonAfterInvite()) {
              simulateRealClick(findDoneButtonAfterInvite());
            }
            break;
          }

          if (isInvitationSentConfirmationVisible()) {
            const lateDone = findDoneButtonAfterInvite();
            if (lateDone) simulateRealClick(lateDone);
            outcome = "success";
            break;
          }

          const bodyText = (document.body.innerText || "").toLowerCase();
          if (
            bodyText.includes("something went wrong") ||
            bodyText.includes("unable to invite") ||
            bodyText.includes("invalid email") ||
            bodyText.includes("already been invited")
          ) {
            outcome = "back";
            break;
          }

          await sleep(160);
        }

        if (outcome === "success") {
          await recordSuccessMail(targetEmail);
        } else {
          await recordBackMail(targetEmail);
          closeOpenModalIfAny();
        }

        await removeSentEmailFromStorage(targetEmail);
        lastTypedInviteEmail = "";

        await sleep(350);
        await updateControlWidgetUI("Re-opening Invite modal...");
        await reopenInviteDeveloperModal();
        await updateControlWidgetUI();
      } finally {
        manualWatcherRunning = false;
      }
    },
    true,
  );
}

// ---------------- Floating Control Window + Report Modal ----------------
function createControlWidget() {
  if (!isExtensionValid()) return;
  if (document.getElementById("pp-auto-controller")) return;

  const box = document.createElement("div");
  box.id = "pp-auto-controller";
  box.style.cssText = `
    position: fixed;
    bottom: 20px;
    right: 20px;
    z-index: 999999;
    background: #0f172a;
    color: #f8fafc;
    border: 1px solid #334155;
    border-radius: 10px;
    padding: 12px 14px;
    box-shadow: 0 10px 25px rgba(0, 0, 0, 0.35);
    font-family: Arial, sans-serif;
    font-size: 12px;
    min-width: 245px;
    user-select: none;
  `;

  box.innerHTML = `
    <div id="pp-ctrl-header" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;cursor:move;">
      <strong style="font-size:12px;color:#38bdf8;">PayPal Inviter Control</strong>
      <button id="pp-min-btn" title="Minimize" style="background:none;border:none;color:#94a3b8;font-size:14px;cursor:pointer;padding:0 4px;">—</button>
    </div>
    <div id="pp-ctrl-body">
      <div id="pp-ctrl-banner" style="display:none;background:#14532d;border:1px solid #22c55e;color:#bbf7d0;padding:6px 8px;border-radius:6px;margin-bottom:8px;font-weight:bold;text-align:center;">
        Ready — Enter mail, check & click Invite
      </div>
      <div id="pp-ctrl-status" style="margin-bottom:5px;color:#cbd5e1;">Status: Auto Done & Re-Open Ready</div>
      <div id="pp-ctrl-queue" style="margin-bottom:4px;color:#94a3b8;font-size:11px;">Remaining: 0</div>
      <div id="pp-ctrl-counts" style="margin-bottom:10px;font-size:11px;">
        <span style="color:#4ade80;font-weight:bold;">Success: <span id="pp-success-num">0</span></span> |
        <span style="color:#f87171;font-weight:bold;">Back: <span id="pp-back-num">0</span></span>
      </div>
      <div style="display:flex;gap:6px;margin-bottom:6px;">
        <button id="pp-send-btn" style="flex:1;padding:7px 8px;border:none;border-radius:6px;font-weight:bold;cursor:pointer;background:#22c55e;color:#052e16;">
          Open Modal
        </button>
        <button id="pp-pause-btn" style="flex:1;padding:7px 8px;border:none;border-radius:6px;font-weight:bold;cursor:pointer;background:#f59e0b;color:#0f172a;">
          Pause
        </button>
      </div>
      <button id="pp-report-btn" style="width:100%;padding:6px 8px;border:1px solid #475569;border-radius:6px;font-weight:bold;cursor:pointer;background:#1e293b;color:#e2e8f0;font-size:11px;">
        View Success & Back Report
      </button>
      <div id="pp-report-panel" style="display:none;margin-top:8px;background:#020617;border:1px solid #334155;border-radius:6px;padding:8px;max-height:220px;overflow-y:auto;">
        <div style="color:#4ade80;font-weight:bold;margin-bottom:3px;font-size:11px;">Success Mails:</div>
        <textarea id="pp-panel-success" readonly style="width:100%;height:55px;background:#0f172a;color:#dcfce7;border:1px solid #1e293b;border-radius:4px;font-size:10px;box-sizing:border-box;margin-bottom:6px;"></textarea>
        <div style="color:#f87171;font-weight:bold;margin-bottom:3px;font-size:11px;">Back Mails:</div>
        <textarea id="pp-panel-back" readonly style="width:100%;height:55px;background:#0f172a;color:#fee2e2;border:1px solid #1e293b;border-radius:4px;font-size:10px;box-sizing:border-box;margin-bottom:6px;"></textarea>
        <div style="display:flex;gap:6px;">
          <button id="pp-copy-rep-btn" style="flex:1;padding:5px;border:none;border-radius:4px;background:#0284c7;color:#fff;font-size:10px;font-weight:bold;cursor:pointer;">Copy Both</button>
          <button id="pp-close-rep-btn" style="flex:1;padding:5px;border:none;border-radius:4px;background:#475569;color:#fff;font-size:10px;font-weight:bold;cursor:pointer;">Close</button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(box);

  const header = document.getElementById("pp-ctrl-header");
  let isDragging = false;
  let offsetX = 0;
  let offsetY = 0;

  header.addEventListener("mousedown", (e) => {
    if (e.target.id === "pp-min-btn") return;
    isDragging = true;
    const rect = box.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    box.style.right = "auto";
    box.style.bottom = "auto";
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
  });

  document.addEventListener("mousemove", (e) => {
    if (!isDragging) return;
    box.style.left = `${e.clientX - offsetX}px`;
    box.style.top = `${e.clientY - offsetY}px`;
  });

  document.addEventListener("mouseup", () => {
    isDragging = false;
  });

  document.getElementById("pp-min-btn").addEventListener("click", () => {
    const body = document.getElementById("pp-ctrl-body");
    body.style.display = body.style.display === "none" ? "block" : "none";
  });

  document.getElementById("pp-send-btn").addEventListener("click", async () => {
    if (!(await hasValidLicense())) {
      await updateControlWidgetUI("License Required / Locked");
      return;
    }
    await reopenInviteDeveloperModal();
    await updateControlWidgetUI("Ready for next invite");
  });

  document
    .getElementById("pp-pause-btn")
    .addEventListener("click", async () => {
      isPaused = !isPaused;
      await safeStorageSet({ automationPaused: isPaused });
      await updateControlWidgetUI();
    });

  document
    .getElementById("pp-report-btn")
    .addEventListener("click", async () => {
      if (!(await hasValidLicense())) {
        await updateControlWidgetUI("License Required / Locked");
        return;
      }
      const panel = document.getElementById("pp-report-panel");
      const isOpen = panel.style.display === "block";
      panel.style.display = isOpen ? "none" : "block";
      if (!isOpen) {
        await populateReportPanel();
      }
    });

  document.getElementById("pp-close-rep-btn").addEventListener("click", () => {
    document.getElementById("pp-report-panel").style.display = "none";
  });

  document.getElementById("pp-copy-rep-btn").addEventListener("click", () => {
    const s = document.getElementById("pp-panel-success")?.value || "";
    const b = document.getElementById("pp-panel-back")?.value || "";
    const text = `Success Mails:\n${s || "(None)"}\n\nBack Mails:\n${b || "(None)"}`;
    navigator.clipboard?.writeText(text).catch(() => {});
  });

  updateControlWidgetUI();
}

async function populateReportPanel() {
  if (!isExtensionValid()) {
    cleanupInvalidContext();
    return;
  }
  const sBox = document.getElementById("pp-panel-success");
  const bBox = document.getElementById("pp-panel-back");
  if (!sBox || !bBox) return;

  const data = await safeStorageGet(["successMails", "backMails"]);
  if (!data) return;
  const successList = Array.isArray(data.successMails) ? data.successMails : [];
  const backList = Array.isArray(data.backMails) ? data.backMails : [];

  sBox.value = successList.join("\n");
  bBox.value = backList.join("\n");
}

async function updateControlWidgetUI(customStatusText = "") {
  if (!isExtensionValid()) {
    cleanupInvalidContext();
    return;
  }

  const statusEl = document.getElementById("pp-ctrl-status");
  const queueEl = document.getElementById("pp-ctrl-queue");
  const pauseBtn = document.getElementById("pp-pause-btn");
  const bannerEl = document.getElementById("pp-ctrl-banner");
  const successNumEl = document.getElementById("pp-success-num");
  const backNumEl = document.getElementById("pp-back-num");
  if (!statusEl || !queueEl || !pauseBtn) return;

  const data = await safeStorageGet([
    "inviteQueue",
    "successMails",
    "backMails",
    "ppLicenseValid",
  ]);
  if (!data) return;
  const queueList = Array.isArray(data.inviteQueue) ? data.inviteQueue : [];
  const successList = Array.isArray(data.successMails) ? data.successMails : [];
  const backList = Array.isArray(data.backMails) ? data.backMails : [];
  const licenseOk = Boolean(data.ppLicenseValid);

  queueEl.textContent = `Remaining: ${queueList.length}`;
  if (successNumEl) successNumEl.textContent = successList.length;
  if (backNumEl) backNumEl.textContent = backList.length;

  const panel = document.getElementById("pp-report-panel");
  if (panel && panel.style.display === "block") {
    await populateReportPanel();
  }

  if (bannerEl) {
    bannerEl.style.display = licenseOk && isLoginSuccess ? "block" : "none";
  }

  if (!licenseOk) {
    statusEl.textContent = "Status: License Required / Locked";
    statusEl.style.color = "#f87171";
    return;
  }

  if (customStatusText) {
    statusEl.textContent = `Status: ${customStatusText}`;
    statusEl.style.color = "#38bdf8";
    return;
  }

  if (isPaused) {
    statusEl.textContent = "Status: Paused";
    statusEl.style.color = "#fbbf24";
    pauseBtn.textContent = "Play";
    pauseBtn.style.background = "#38bdf8";
    pauseBtn.style.color = "#082f49";
  } else {
    statusEl.textContent = "Status: Auto Done & Re-Open Ready";
    statusEl.style.color = "#4ade80";
    pauseBtn.textContent = "Pause";
    pauseBtn.style.background = "#f59e0b";
    pauseBtn.style.color = "#0f172a";
  }
}

if (isExtensionValid() && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((request) => {
    if (!isExtensionValid()) {
      cleanupInvalidContext();
      return;
    }
    if (request.action === "runInviteNow") {
      hasValidLicense().then(async (ok) => {
        if (!ok) {
          await updateControlWidgetUI("License Required / Locked");
          return;
        }
        await reopenInviteDeveloperModal();
        await updateControlWidgetUI("Ready for next invite");
      });
    }
  });
}

if (isExtensionValid() && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !isExtensionValid()) return;
    if (
      changes.successMails ||
      changes.backMails ||
      changes.inviteQueue ||
      changes.ppLicenseValid
    ) {
      updateControlWidgetUI();
    }
  });
}

// ---------------- Separate Part 1: Login + TOTP 2FA + 1x Refresh + Auto Done Guard ----------------
if (isExtensionValid()) {
  attachManualInviteListeners();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", createControlWidget);
  } else {
    createControlWidget();
  }

  // Fallback watcher if "We've emailed an invitation..." screen appears with a Done button
  setInterval(async () => {
    if (!isExtensionValid() || manualWatcherRunning) return;
    if (!(await hasValidLicense())) return;
    if (isInvitationSentConfirmationVisible()) {
      const doneBtn = findDoneButtonAfterInvite();
      if (doneBtn) {
        simulateRealClick(doneBtn);
        if (lastTypedInviteEmail) {
          await recordSuccessMail(lastTypedInviteEmail);
          await removeSentEmailFromStorage(lastTypedInviteEmail);
          lastTypedInviteEmail = "";
        }
        await sleep(350);
        await reopenInviteDeveloperModal();
        await updateControlWidgetUI();
      }
    }
  }, 500);

  safeStorageGet([
    "ppEmail",
    "ppPass",
    "ppTotpSecret",
    "shouldAutoLogin",
    "waitingForManual2FA",
    "refreshCountLeft",
    "automationPaused",
    "loginSuccessShown",
  ]).then(async (data) => {
    if (!data || !isExtensionValid()) return;

    isPaused = Boolean(data.automationPaused);
    isLoginSuccess = Boolean(data.loginSuccessShown);
    createControlWidget();
    await updateControlWidgetUI();

    const licenseOk = await hasValidLicense();
    if (!licenseOk) {
      await updateControlWidgetUI("License Required / Locked");
      return;
    }

    const refreshLeft = Number(data.refreshCountLeft || 0);
    if (
      !data.shouldAutoLogin &&
      !data.waitingForManual2FA &&
      refreshLeft <= 0
    ) {
      return;
    }

    let emailFilled = false;
    let passFilled = false;
    let focusedOnce = false;
    let reloadScheduled = false;
    let twoFaAttempted = false;

    loginTimer = setInterval(async () => {
      if (!isExtensionValid()) {
        cleanupInvalidContext();
        return;
      }

      if (!(await hasValidLicense())) {
        await updateControlWidgetUI("License Required / Locked");
        return;
      }

      createControlWidget();

      if (isPaused) {
        await updateControlWidgetUI();
        return;
      }

      if (isLoggedInUsersPage()) {
        if (refreshLeft > 0 && !reloadScheduled) {
          reloadScheduled = true;
          clearInterval(loginTimer);

          const nextCount = refreshLeft - 1;
          const markLoginSuccess = nextCount <= 0;

          await safeStorageSet({
            shouldAutoLogin: false,
            waitingForManual2FA: false,
            refreshCountLeft: nextCount,
            loginSuccessShown: markLoginSuccess,
          });

          setTimeout(() => {
            window.location.reload();
          }, 450);
        } else if (refreshLeft <= 0) {
          isLoginSuccess = true;
          await safeStorageSet({
            shouldAutoLogin: false,
            waitingForManual2FA: false,
            refreshCountLeft: 0,
            loginSuccessShown: true,
          });
          clearInterval(loginTimer);
          await updateControlWidgetUI();
        }
        return;
      }

      if (isTwoFactorScreen()) {
        if (!twoFaAttempted && data.ppTotpSecret) {
          twoFaAttempted = true;
          await safeStorageSet({
            shouldAutoLogin: false,
            waitingForManual2FA: false,
          });
          await tryAutoFillTwoFactor(data.ppTotpSecret);
          return;
        }

        if (!data.waitingForManual2FA) {
          await safeStorageSet({
            shouldAutoLogin: false,
            waitingForManual2FA: true,
          });
        }

        if (!focusedOnce) {
          const firstBox = document.querySelector(
            "input[maxlength='1'], input[type='tel'], input[type='text']",
          );
          if (firstBox && firstBox.offsetParent !== null) {
            firstBox.focus();
            focusedOnce = true;
          }
        }
        return;
      }

      if (data.shouldAutoLogin) {
        const emailField = document.querySelector("#email");
        const nextBtn = document.querySelector("#btnNext");
        if (
          data.ppEmail &&
          emailField &&
          !emailFilled &&
          emailField.offsetParent !== null
        ) {
          setNativeValue(emailField, data.ppEmail);
          emailFilled = true;
          if (nextBtn && !nextBtn.disabled) {
            setTimeout(() => nextBtn.click(), 180);
          }
        }

        const passField = document.querySelector("#password");
        const loginBtn = document.querySelector("#btnLogin");
        if (
          data.ppPass &&
          passField &&
          !passFilled &&
          passField.offsetParent !== null
        ) {
          setNativeValue(passField, data.ppPass);
          passFilled = true;
          if (loginBtn && !loginBtn.disabled) {
            setTimeout(() => loginBtn.click(), 200);
          }
        }
      }
    }, 250);

    setTimeout(() => {
      if (loginTimer) clearInterval(loginTimer);
    }, 180000);
  });
}
