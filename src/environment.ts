/** TypeHelm settings take precedence over their legacy equivalents. */
export function settingName(key: string): string {
  const name = "TYPEHELM_" + key;
  const legacy = "TYPESOL_" + key;
  return process.env[name] !== undefined || process.env[legacy] === undefined ? name : legacy;
}

export function setting(key: string): string | undefined {
  return process.env[settingName(key)];
}
