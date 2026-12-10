/* =========================================================================
   cloud-config.js — where the app finds its cloud database
   -------------------------------------------------------------------------
   Both values are PUBLIC by design (the publishable key identifies the app,
   not a person, and opens nothing without a signed-in user). Never put the
   secret key (sb_secret_...) or the database password in this file.
   ========================================================================= */
window.AMIRIX_CLOUD = {
  url: 'https://lxlzfykuhijcxcajrdad.supabase.co',
  key: 'sb_publishable_yJRr_pKH-c_3Twk-mdAttQ_Bpo5GT4L',
  /* how often to look for other people's changes, in milliseconds */
  pollMs: 10000
};
