// ===== 🚀 START SOURCE PRESETS — owner ke buttons =====
//
// Owner ka naya rule (2026-11-09):
//   "otp bot + chromium" aur "otp bot + swiggy world" — do saaf options.
//   Wajah: agar Swiggy World Bot kaam na kare to kam se kam Chromium wala
//   rasta to chale (number + OTP dono tab bhi OTP bot se hi aate hain).
//
// Matlab: number + OTP kahan se, aur Swiggy account kaun banayega.
//   • otp_chromium → number+OTP OTP bot (Hermes/Hathi) se, Swiggy ka kaam is
//                    bot ke apne bridge se (Chromium + proxy/WAF solver).
//   • otp_world    → number+OTP OTP bot se, Swiggy ka kaam
//                    @SwiggyByworldBot ke buttons se.
//   • hathi        → Hathi OTP bot chun kar + Swiggy World (same as otp_world
//                    par uska profile fix).
//   • world        → number+OTP Firebase pool se, Swiggy ka kaam World Bot se.
//   • hermes_world → purana id (legacy alias of otp_world) — purane buttons ka
//                    callback_data kaam karta rahe.
//
// YE FILE PURE HAI (koi network/session nahi) — isliye test karna aasan hai.

import { OTP_BOT_PROFILE_IDS } from './otp-bot-profiles.js';

// Pickers par ye buttons dikhte hain (order yahi rehta hai).
export const START_SOURCE_PRESET_IDS = ['swiggy_pro', 'zepto_pro', 'blinkit_pro', 'toing_pro', 'otp_chromium', 'otp_world', 'itryiget', 'hathi', 'world'];
// Purane id bhi valid rehte hain (chat me pada purana button dab jaye to).
export const LEGACY_START_SOURCE_PRESET_IDS = ['hermes_world', 'toing_itryiget', 'toing_hermes', 'toing_hathi', 'zepto_itryiget', 'zepto_hermes', 'zepto_hathi', 'swiggy_itryiget', 'swiggy_hermes', 'swiggy_hathi', 'blinkit_itryiget', 'blinkit_hermes', 'blinkit_hathi'];

export const START_SOURCE_PRESETS = {
  // 0) 🍔 SWIGGY PRO SIGNUP — storelex.store/swiggy_web API flow
  //    (owner rule: already registered number => fauran skip)
  swiggy_pro: {
    id: 'swiggy_pro',
    label: '🍔 SWIGGY PRO SIGNUP',
    shortLabel: 'Swiggy Pro Web',
    sourceMode: 'telegram',
    otpBotProfile: null,          // user can choose Hermes or Hathi
    telegramOtpMode: true,
    accountEngine: 'swiggy_pro',
    lines: [
      '🍔 Flow: <b>Swiggy Pro</b> (storelex.store/swiggy_web API)',
      '⏭ Already registered number: <b>fauran SKIP</b>',
      '📨 Number + OTP: <b>Hathi 🐘 ya Hermes 📨 bot</b>',
      '⚡ OTP verify & session export (.json) automatic',
    ],
  },
  swiggy_itryiget: {
    id: 'swiggy_itryiget',
    label: '🍔 SWIGGY PRO + I TRY I GET',
    shortLabel: 'Swiggy + @its_otp_bot',
    sourceMode: 'telegram',
    otpBotProfile: 'itryiget',
    telegramOtpMode: true,
    accountEngine: 'swiggy_pro',
    lines: [
      '🍔 Flow: <b>Swiggy Pro</b> (storelex.store/swiggy_web API)',
      '⏭ Already registered = fauran skip · ⚡ <b>@its_otp_bot</b>',
    ],
  },
  swiggy_hermes: {
    id: 'swiggy_hermes',
    label: '🍔 SWIGGY PRO + HERMES',
    shortLabel: 'Swiggy + Hermes',
    sourceMode: 'telegram',
    otpBotProfile: 'hermes',
    telegramOtpMode: true,
    accountEngine: 'swiggy_pro',
    lines: [
      '🍔 Flow: <b>Swiggy Pro</b> (storelex.store/swiggy_web API)',
      '⏭ Already registered = fauran skip · 📨 <b>@HermeshuOTPROBOT</b>',
    ],
  },
  swiggy_hathi: {
    id: 'swiggy_hathi',
    label: '🍔 SWIGGY PRO + HATHI',
    shortLabel: 'Swiggy + Hathi',
    sourceMode: 'telegram',
    otpBotProfile: 'hathi',
    telegramOtpMode: true,
    accountEngine: 'swiggy_pro',
    lines: [
      '🍔 Flow: <b>Swiggy Pro</b> (storelex.store/swiggy_web API)',
      '⏭ Already registered = fauran skip · 🐘 <b>@Hathi_otp_bot</b>',
    ],
  },
  // 1) 🛒 ZEPTO PRO SIGNUP — storelex.store/zzbot API flow (OTP login + export)
  zepto_pro: {
    id: 'zepto_pro',
    label: '🛒 ZEPTO PRO SIGNUP',
    shortLabel: 'Zepto Pro Web',
    sourceMode: 'telegram',
    otpBotProfile: null,          // user can choose Hermes or Hathi
    telegramOtpMode: true,
    accountEngine: 'zepto_pro',
    lines: [
      '🛒 Flow: <b>Zepto Pro</b> (storelex.store/zzbot API)',
      '📨 Number + OTP: <b>Hathi 🐘 ya Hermes 📨 bot</b>',
      '⚡ OTP verify & session export (.json) automatic',
    ],
  },
  zepto_itryiget: {
    id: 'zepto_itryiget',
    label: '🛒 ZEPTO PRO + I TRY I GET',
    shortLabel: 'Zepto + @its_otp_bot',
    sourceMode: 'telegram',
    otpBotProfile: 'itryiget',
    telegramOtpMode: true,
    accountEngine: 'zepto_pro',
    lines: [
      '🛒 Flow: <b>Zepto Pro</b> (storelex.store/zzbot API)',
      '⚡ Number + OTP: <b>@its_otp_bot</b>',
    ],
  },
  zepto_hermes: {
    id: 'zepto_hermes',
    label: '🛒 ZEPTO PRO + HERMES',
    shortLabel: 'Zepto + Hermes',
    sourceMode: 'telegram',
    otpBotProfile: 'hermes',
    telegramOtpMode: true,
    accountEngine: 'zepto_pro',
    lines: [
      '🛒 Flow: <b>Zepto Pro</b> (storelex.store/zzbot API)',
      '📨 Number + OTP: <b>@HermeshuOTPROBOT</b>',
    ],
  },
  zepto_hathi: {
    id: 'zepto_hathi',
    label: '🛒 ZEPTO PRO + HATHI',
    shortLabel: 'Zepto + Hathi',
    sourceMode: 'telegram',
    otpBotProfile: 'hathi',
    telegramOtpMode: true,
    accountEngine: 'zepto_pro',
    lines: [
      '🛒 Flow: <b>Zepto Pro</b> (storelex.store/zzbot API)',
      '🐘 Number + OTP: <b>@Hathi_otp_bot</b>',
    ],
  },
  // ⚡ BLINKIT PRO SIGNUP — storelex.store/webapp API flow (OTP login + export)
  blinkit_pro: {
    id: 'blinkit_pro',
    label: '⚡ BLINKIT PRO SIGNUP',
    shortLabel: 'Blinkit Pro Web',
    sourceMode: 'telegram',
    otpBotProfile: null,          // user can choose Hermes or Hathi
    telegramOtpMode: true,
    accountEngine: 'blinkit_pro',
    lines: [
      '⚡ Flow: <b>Blinkit Pro</b> (storelex.store/webapp API)',
      '🔑 Access key preflight (validate_key) + OTP login',
      '📨 Number + OTP: <b>Hathi 🐘 ya Hermes 📨 bot</b>',
      '⚡ OTP verify & session export (.json) automatic',
    ],
  },
  blinkit_itryiget: {
    id: 'blinkit_itryiget',
    label: '⚡ BLINKIT PRO + I TRY I GET',
    shortLabel: 'Blinkit + @its_otp_bot',
    sourceMode: 'telegram',
    otpBotProfile: 'itryiget',
    telegramOtpMode: true,
    accountEngine: 'blinkit_pro',
    lines: [
      '⚡ Flow: <b>Blinkit Pro</b> (storelex.store/webapp API)',
      '⚡ Number + OTP: <b>@its_otp_bot</b>',
    ],
  },
  blinkit_hermes: {
    id: 'blinkit_hermes',
    label: '⚡ BLINKIT PRO + HERMES',
    shortLabel: 'Blinkit + Hermes',
    sourceMode: 'telegram',
    otpBotProfile: 'hermes',
    telegramOtpMode: true,
    accountEngine: 'blinkit_pro',
    lines: [
      '⚡ Flow: <b>Blinkit Pro</b> (storelex.store/webapp API)',
      '📨 Number + OTP: <b>@HermeshuOTPROBOT</b>',
    ],
  },
  blinkit_hathi: {
    id: 'blinkit_hathi',
    label: '⚡ BLINKIT PRO + HATHI',
    shortLabel: 'Blinkit + Hathi',
    sourceMode: 'telegram',
    otpBotProfile: 'hathi',
    telegramOtpMode: true,
    accountEngine: 'blinkit_pro',
    lines: [
      '⚡ Flow: <b>Blinkit Pro</b> (storelex.store/webapp API)',
      '🐘 Number + OTP: <b>@Hathi_otp_bot</b>',
    ],
  },
  // 1) 🌐 TOING PRO WEB SIGNUP — storelex.store/toing_web API flow
  toing_pro: {
    id: 'toing_pro',
    label: '🌐 TOING PRO WEB SIGNUP',
    shortLabel: 'Toing Pro Web',
    sourceMode: 'telegram',
    otpBotProfile: null,          // user can choose Hermes or Hathi
    telegramOtpMode: true,
    accountEngine: 'toing_pro',
    lines: [
      '🌐 Flow: <b>Toing Pro Web</b> (storelex.store API)',
      '📨 Number + OTP: <b>Hathi 🐘 ya Hermes 📨 bot</b>',
      '⚡ Auto new / old detection, OTP verify & session export',
    ],
  },
  toing_itryiget: {
    id: 'toing_itryiget',
    label: '🌐 TOING PRO + I TRY I GET',
    shortLabel: 'Toing + @its_otp_bot',
    sourceMode: 'telegram',
    otpBotProfile: 'itryiget',
    telegramOtpMode: true,
    accountEngine: 'toing_pro',
    lines: [
      '🌐 Flow: <b>Toing Pro Web</b> (storelex.store API)',
      '⚡ Number + OTP: <b>@its_otp_bot</b>',
    ],
  },
  toing_hermes: {
    id: 'toing_hermes',
    label: '🌐 TOING PRO + HERMES',
    shortLabel: 'Toing + Hermes',
    sourceMode: 'telegram',
    otpBotProfile: 'hermes',
    telegramOtpMode: true,
    accountEngine: 'toing_pro',
    lines: [
      '🌐 Flow: <b>Toing Pro Web</b> (storelex.store API)',
      '📨 Number + OTP: <b>@HermeshuOTPROBOT</b>',
    ],
  },
  toing_hathi: {
    id: 'toing_hathi',
    label: '🌐 TOING PRO + HATHI',
    shortLabel: 'Toing + Hathi',
    sourceMode: 'telegram',
    otpBotProfile: 'hathi',
    telegramOtpMode: true,
    accountEngine: 'toing_pro',
    lines: [
      '🌐 Flow: <b>Toing Pro Web</b> (storelex.store API)',
      '🐘 Number + OTP: <b>@Hathi_otp_bot</b>',
    ],
  },
  // 1) 🧩 OTP bot + CHROMIUM — number/OTP OTP bot se, account is bot ke apne
  //    Swiggy bridge (Chromium) se. Yehi fallback hai: World Bot na chale to
  //    batch isi se chalta rahega.
  otp_chromium: {
    id: 'otp_chromium',
    label: '🧩 OTP BOT + CHROMIUM',
    shortLabel: 'OTP bot + Chromium',
    sourceMode: 'telegram',
    otpBotProfile: null,          // jo OTP bot abhi chuna hai wahi rehta hai
    telegramOtpMode: true,
    accountEngine: 'direct',
    lines: [
      '📨 Number + OTP: <b>aapka OTP bot</b> (Hermes / Hathi)',
      '🧩 Swiggy login/create: <b>Chromium</b> — is bot ka apna bridge',
    ],
  },
  // 2) 🌍 OTP bot + SWIGGY WORLD — number/OTP OTP bot se, account
  //    @SwiggyByworldBot ke buttons se.
  otp_world: {
    id: 'otp_world',
    label: '🌍 OTP BOT + SWIGGY WORLD',
    shortLabel: 'OTP bot + World',
    sourceMode: 'telegram',
    otpBotProfile: null,          // jo OTP bot abhi chuna hai wahi rehta hai
    telegramOtpMode: true,
    accountEngine: 'worldbot',
    lines: [
      '📨 Number + OTP: <b>aapka OTP bot</b> (Hermes / Hathi)',
      '🌍 Swiggy login/delete: <b>@SwiggyByworldBot</b> (buttons click)',
    ],
  },
  // 3) Legacy alias — purane "HERMESHU + SWIGGYBYWORLD" button ka id.
  hermes_world: {
    id: 'hermes_world',
    label: '🤝 HERMESHU + SWIGGYBYWORLD',
    shortLabel: 'Hermes + World',
    sourceMode: 'telegram',
    otpBotProfile: 'hermes',
    telegramOtpMode: true,
    accountEngine: 'worldbot',
    lines: [
      '📨 Number + OTP: <b>@HermeshuOTPROBOT</b>',
      '🌍 Swiggy login/delete: <b>@SwiggyByworldBot</b> (buttons click)',
    ],
  },
  // 2) Hathi number/OTP + World Bot account (owner: "HATHI WALA BOT BHI
  //    SWIGGY BY WORLD KE SAATH HOGA")
  itryiget: {
    id: 'itryiget',
    label: '⚡ I TRY I GET (@its_otp_bot)',
    shortLabel: 'I Try I Get + World',
    sourceMode: 'telegram',
    otpBotProfile: 'itryiget',
    telegramOtpMode: true,
    accountEngine: 'worldbot',
    lines: [
      '⚡ Number + OTP: <b>@its_otp_bot</b>',
      '🌍 Swiggy login/delete: <b>@SwiggyByworldBot</b> (buttons click, no proxy)',
    ],
  },
  hathi: {
    id: 'hathi',
    label: '🐘 HATHI WALA BOT',
    shortLabel: 'Hathi + World',
    sourceMode: 'telegram',
    otpBotProfile: 'hathi',
    telegramOtpMode: true,
    accountEngine: 'worldbot',
    lines: [
      '🐘 Number + OTP: <b>@Hathi_otp_bot</b>',
      '🌍 Swiggy login/delete: <b>@SwiggyByworldBot</b> (buttons click, no proxy)',
    ],
  },
  // 3) Firebase number/OTP + World Bot account
  world: {
    id: 'world',
    label: '🌍 SWIGGY BY WORLD',
    shortLabel: 'Swiggy by World',
    sourceMode: 'firebase',
    otpBotProfile: null,
    telegramOtpMode: false,
    accountEngine: 'worldbot',
    lines: [
      '🔥 Number + OTP: <b>Firebase pool</b> (device scan + SMS inbox)',
      '🌍 Swiggy login/delete: <b>@SwiggyByworldBot</b> (buttons click, no proxy)',
    ],
  },
};

export function isStartSourcePresetId(value = '') {
  const id = String(value || '').trim().toLowerCase();
  return START_SOURCE_PRESET_IDS.includes(id) || LEGACY_START_SOURCE_PRESET_IDS.includes(id);
}

// Purana id → naya id (purane button dabne par bhi sahi option chale).
export function canonicalStartSourcePresetId(value = '') {
  const id = String(value || '').trim().toLowerCase();
  if (id === 'hermes_world') return 'otp_world';
  return id;
}

export function listStartSourcePresets() {
  return START_SOURCE_PRESET_IDS.map((id) => START_SOURCE_PRESETS[id]).filter(Boolean);
}

export function getStartSourcePreset(value = '') {
  const id = String(value || '').trim().toLowerCase();
  if (START_SOURCE_PRESETS[id]) return START_SOURCE_PRESETS[id];
  return null;
}

// Preset → settings patch (bs.setSetting ko jo dena hai).
export function startSourcePresetSettings(preset = null) {
  if (!preset) return null;
  const engine = preset.accountEngine === 'worldbot'
    ? 'worldbot'
    : (preset.accountEngine === 'toing_pro'
      ? 'toing_pro'
      : (preset.accountEngine === 'zepto_pro'
        ? 'zepto_pro'
        : (preset.accountEngine === 'swiggy_pro'
          ? 'swiggy_pro'
          : (preset.accountEngine === 'blinkit_pro' ? 'blinkit_pro' : 'direct'))));
  const patch = {
    telegramOtpMode: preset.telegramOtpMode === true,
    accountEngine: engine,
  };
  if (preset.otpBotProfile && OTP_BOT_PROFILE_IDS.includes(preset.otpBotProfile)) {
    patch.otpBotProfile = preset.otpBotProfile;
  }
  return patch;
}

// Callback data / log ke liye chhota naam.
export function startSourcePresetLine(preset = null) {
  if (!preset) return '';
  return `${preset.label} → number/OTP ${preset.sourceMode === 'telegram' ? preset.otpBotProfile : 'firebase'} · engine ${preset.accountEngine}`;
}
