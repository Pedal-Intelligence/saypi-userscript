// Private windows always retain local recovery. Do not send on platforms
// without the corresponding data controls.
export function canReport(root: string, privateWindow: boolean | undefined) {
  return root.startsWith("chrome-extension://") && privateWindow === false;
}
