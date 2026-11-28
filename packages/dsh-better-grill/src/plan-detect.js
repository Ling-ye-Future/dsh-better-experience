export function isPlanModeActive(assembly) {
  if (!Array.isArray(assembly?.sections)) return false;
  return assembly.sections.some(
    section => section?.name === 'plan:policy' && typeof section.text === 'string' && section.text.trim() !== '',
  );
}
