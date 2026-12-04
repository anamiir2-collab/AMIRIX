/* =========================================================================
   permissions.js — AMIRIX access policy v2 (cloud aware)
   -------------------------------------------------------------------------
   Same API the screens already call (isAdmin, isWarehouse, can, routeAllowed,
   navVisible, state). What changes is where the role comes from: the signed-in
   person's profile in the cloud database.

   Two modes:
     - cloud not configured  -> local mode, exactly today's behaviour
                                (single device, everyone is admin)
     - cloud configured      -> the role comes from amirix_profiles and the
                                screens are gated by it
   ========================================================================= */
(function (global) {
  'use strict';

  const state = {
    role: null,          /* 'admin' | 'warehouse' | 'none' | null */
    userId: null,
    email: null,
    fullName: 'مستخدم محلي',
    active: true
  };

  /* evaluated lazily: cloud-config.js may load after this file */
  const cloudOn = () => !!(global.AMIRIX_CLOUD && global.AMIRIX_CLOUD.url && global.AMIRIX_CLOUD.key);

  /* routes each role may open. admin: everything (no list needed). */
  const WAREHOUSE_ROUTES = new Set(['dashboard', 'inventory', 'issuedocs']);

  /* actions each role may perform. admin: everything. */
  const WAREHOUSE_ACTIONS = new Set(['add', 'addPermit', 'edit', 'print', 'export']);

  const PERM = {
    state,
    ROLES: { ADMIN: 'admin', WAREHOUSE: 'warehouse', LOCAL: 'local', NONE: null },

    isAdmin: () => (cloudOn() ? state.role === 'admin' : true),
    isWarehouse: () => (cloudOn() ? state.role === 'warehouse' : false),
    isLocal: () => !cloudOn(),
    signedIn: () => (cloudOn() ? state.role != null : false),
    role: () => (cloudOn() ? state.role : 'local'),
    roleLabel: () => {
      if (!cloudOn()) return 'استخدام محلي';
      if (state.role === 'admin') return 'مدير النظام';
      if (state.role === 'warehouse') return 'أمين مخزن';
      return 'غير مفعّل';
    },

    can: (action) => {
      if (!cloudOn()) return true;
      if (state.role === 'admin') return true;
      if (state.role === 'warehouse') return WAREHOUSE_ACTIONS.has(action);
      return false;
    },

    routeAllowed: (route) => {
      if (!cloudOn()) return true;
      if (state.role === 'admin') return true;
      if (state.role === 'warehouse') return WAREHOUSE_ROUTES.has(route);
      return false;
    },

    navVisible: (route) => PERM.routeAllowed(route),

    /* kept for screens that asked whether the keeper window is open */
    inKeeperWindow: () => true,

    /* called by cloud.js after sign-in and at boot when a session exists */
    setProfile: (profile) => {
      if (!profile) { state.role = null; state.email = null; state.userId = null; return; }
      state.role = profile.role || null;
      state.email = profile.email || null;
      state.userId = profile.userId || null;
      state.fullName = profile.fullName || profile.email || 'مستخدم';
      state.active = profile.active !== false;
      try {
        global.dispatchEvent(new CustomEvent('amirix-perm-change', { detail: { role: state.role } }));
      } catch (e) { /* ignore */ }
    }
  };

  global.PERM = PERM;

  /* Compatibility shim for legacy screens: it never creates a network client.
     The real client lives in cloud.js. */
  global.SB = { client: () => null, humanError: (e) => (e && e.message) || String(e || '') };

  if (typeof module !== 'undefined' && module.exports) module.exports = PERM;
})(typeof window !== 'undefined' ? window : globalThis);
