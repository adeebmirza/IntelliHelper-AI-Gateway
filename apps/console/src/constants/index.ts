import { app, layout, showOnce } from "./app";
import { audit } from "./audit";
import { changePassword, join, login } from "./auth";
import {
  common,
  errorBoundary,
  errors,
  modeToggle,
  states,
} from "./common";
import { home } from "./home";
import { keys } from "./keys";
import { limits, rateLimit } from "./limits";
import { logs } from "./logs";
import { models } from "./models";
import { projects } from "./projects";
import { providers } from "./providers";
import { routes } from "./routes";
import { searchTools } from "./search";
import { teams } from "./teams";
import { uiKit } from "./uiKit";
import { usage } from "./usage";

export const TEXT = {
  app,
  common,
  states,
  showOnce,
  layout,
  home,
  login,
  changePassword,
  join,
  keys,
  teams,
  projects,
  providers,
  models,
  routes,
  searchTools,
  limits,
  usage,
  logs,
  audit,
  rateLimit,
  errorBoundary,
  modeToggle,
  errors,
  uiKit,
} as const;

export {
  API_ERROR_MESSAGES,
  SSRF_ERROR_MESSAGES,
} from "./apiErrors";
export {
  CAPABILITY_LABELS,
  PROVIDER_LABELS,
  STRATEGY_LABELS,
} from "./labels";
