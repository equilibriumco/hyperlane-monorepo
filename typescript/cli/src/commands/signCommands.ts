// Commands that send tx and require a key to sign.
// It's useful to have this listed here so the context

// middleware can request keys up front when required.
export const SIGN_COMMANDS = [
  'apply',
  'create',
  'deploy',
  'send',
  'submit',
  'relayer',
  'rebalancer',
  'pause',
  'unpause',
  'fund',
  'replace-committee',
  'maintenance-submit',
  'transfer-ownership',
];

// Commands that conditionally require keys based on flags
// (e.g., status only needs keys when --relay is passed)
export const CONDITIONAL_SIGN_COMMANDS = ['status'];

export function isSignCommand(argv: any): boolean {
  const command = argv._[0];
  const subCommand = argv._.length > 1 ? argv._[1] : undefined;
  const nestedCommand = argv._.length > 2 ? argv._[2] : undefined;

  // Check if it's a conditional command that only needs keys with --relay
  if (
    CONDITIONAL_SIGN_COMMANDS.includes(command) ||
    (subCommand && CONDITIONAL_SIGN_COMMANDS.includes(subCommand)) ||
    (nestedCommand && CONDITIONAL_SIGN_COMMANDS.includes(nestedCommand))
  ) {
    return !!argv.relay;
  }

  return !!(
    SIGN_COMMANDS.includes(command) ||
    (subCommand && SIGN_COMMANDS.includes(subCommand)) ||
    (nestedCommand && SIGN_COMMANDS.includes(nestedCommand))
  );
}

export enum CommandType {
  WARP_DEPLOY = 'warp:deploy',
  WARP_READ = 'warp:read',
  WARP_SEND = 'warp:send',
  WARP_APPLY = 'warp:apply',
  WARP_CHECK = 'warp:check',
  WARP_REBALANCER = 'warp:rebalancer',
  SEND_MESSAGE = 'send:message',
  STATUS = 'status:',
  SUBMIT = 'submit:',
  RELAYER = 'relayer:',
  CORE_APPLY = 'core:apply',
  CORE_DEPLOY = 'core:deploy',
  CORE_READ = 'core:read',
  CORE_CHECK = 'core:check',
  ICA_DEPLOY = 'ica:deploy',
  ISM_DEPLOY = 'ism:deploy',
  ISM_READ = 'ism:read',
  HOOK_DEPLOY = 'hook:deploy',
  HOOK_APPLY = 'hook:apply',
  HOOK_READ = 'hook:read',
  WARP_ALT_CREATE = 'warp:alt:create',
  WARP_ALT_CHECK = 'warp:alt:check',
  WARP_ALT_READ = 'warp:alt:read',
  WARP_QUOTE_CREATE = 'warp:quote:create',
  WARP_QUOTE_READ = 'warp:quote:read',
  WARP_MIDNIGHT_PAUSE = 'warp:midnight:pause',
  WARP_MIDNIGHT_UNPAUSE = 'warp:midnight:unpause',
  WARP_MIDNIGHT_FUND = 'warp:midnight:fund',
  WARP_MIDNIGHT_STATUS = 'warp:midnight:status',
  WARP_MIDNIGHT_MAINTENANCE_KEY = 'warp:midnight:maintenance-key',
  WARP_MIDNIGHT_MAINTENANCE_SIGN = 'warp:midnight:maintenance-sign',
  WARP_MIDNIGHT_MAINTENANCE_SUBMIT = 'warp:midnight:maintenance-submit',
  WARP_MIDNIGHT_MAINTENANCE_UPDATE = 'warp:midnight:maintenance-update',
  WARP_MIDNIGHT_OWNER_CHECK = 'warp:midnight:owner-check',
  WARP_MIDNIGHT_OWNER_KEY = 'warp:midnight:owner-key',
  WARP_MIDNIGHT_REPLACE_COMMITTEE = 'warp:midnight:replace-committee',
  WARP_MIDNIGHT_TRANSFER_OWNERSHIP = 'warp:midnight:transfer-ownership',
}
