// RliBook Drive — login config (item 6).
//
// Fill these in when the Google OAuth client is ready. NOTHING here
// is a secret: a Google client ID is a public value that belongs in
// the page. No token, key or password ever goes here.
//
// GOOGLE_CLIENT_ID — Google Cloud Console (free, no card) >
//   APIs & Services > Credentials > OAuth client ID (Web application),
//   authorised origin https://rlibook.tech, redirect URI
//   https://rlibook.tech/api/google-auth?step=callback.
//   The SAME client id must also be set as the GOOGLE_CLIENT_ID
//   Pages variable (the server needs it for the code exchange).
//   Empty = the Google button shows "Google login is not set up yet".
window.RLIBOOK_DRIVE_CONFIG = {
  GOOGLE_CLIENT_ID: "880774488931-3htqvtuuvukqsujkan6212bfacst0lf6.apps.googleusercontent.com",
};
