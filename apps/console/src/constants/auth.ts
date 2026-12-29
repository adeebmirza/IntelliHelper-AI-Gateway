export const login = {
  title: "IntelliHelper Gateway",
  description: "Sign in to connect providers, publish models, and see what your apps called.",
  emailLabel: "Email",
  passwordLabel: "Password",
  signIn: "Sign in",
  ssoNote: "Use single sign-on only if your administrator gave you an organization slug.",
  organizationLabel: "Organization",
  organizationHint: "The slug your administrator gave you.",
  continueWithSso: "Continue with SSO",
} as const;

export const changePassword = {
  title: "Change your password",
  description:
    "The first sign-in uses a generated password. Replace it before you continue.",
  currentLabel: "Current password",
  newLabel: "New password",
  newHint: "At least 12 characters.",
  save: "Save password",
} as const;

export const join = {
  title: "Join a team",
  description:
    "Choose the name and password you will use to sign in. If you already have an account, enter that password.",
  nameLabel: "Name",
  passwordLabel: "Password",
  passwordHint: "At least 12 characters.",
  submit: "Join",
  missingToken: "Open the full invitation link. The token is part of the address.",
  successTitle: "You joined",
  success: "Sign in with the email from the invitation.",
  signIn: "Sign in",
} as const;
