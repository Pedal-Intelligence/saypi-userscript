/**
 * This class is a simplified version of the Immersion Service class,
 * with fewer dependencies and a more focused purpose,
 * for client who only need to check the state of the immersive view.
 */
export class ImmersionStateChecker {
  // Pi historically starts hands-free in Focus. On other hosts opening
  // a visual must neither warm up the microphone nor override manual send.
  static isPiFocus() {
    return this.isViewImmersive() && document.body.classList.contains("pi");
  }

  // this function determines whether the immersive view is currently active
  static isViewImmersive() {
    const element = document.documentElement;
    return element.classList.contains("immersive-view");
  }
}
