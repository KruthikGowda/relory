export const nativeEditTool = (name: unknown) =>
  typeof name === 'string' && ['apply_patch', 'Edit', 'Write'].includes(name);
