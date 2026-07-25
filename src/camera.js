// ─────────────────────────────────────────────────────────────────────────────
// CAMERA CONTROLLER
//
// Hand-rolled (deliberately NOT OrbitControls) so the LEFT mouse button stays
// completely free for the tools module.
//
//   ORBIT mode (default)
//     right-drag ............ orbit
//     middle-drag ........... pan
//     shift + right-drag .... pan
//     wheel ................. dolly in/out
//
//   FLY mode
//     W / S ................. forward / back
//     A / D ................. strafe
//     E / Q ................. up / down
//     shift ................. sprint,  ctrl ... crawl
//     hold right mouse ...... look around (no pointer lock)
//     wheel ................. change fly speed
//
//   V ....................... toggle orbit <-> fly
//
// Everything is damped/inertial and frame-rate independent.
// Events are ignored while `enabled === false` and whenever they originate
// inside `#ui-root`.
// ─────────────────────────────────────────────────────────────────────────────
import * as THREE from 'three';

const HALF_PI = Math.PI / 2;
const EPS = 0.000001;

// frame-rate independent damping factor
function damp(rate, dt) {
  return 1 - Math.exp(-rate * Math.max(dt, 0));
}

function isUIEvent(e) {
  const t = e.target;
  if (!t) return false;
  if (typeof t.closest === 'function' && t.closest('#ui-root')) return true;
  const tag = t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return true;
  if (t.isContentEditable) return true;
  return false;
}

export class CameraController {
  constructor(camera, domElement) {
    this.camera = camera;
    this.domElement = domElement || document.body;
    this.enabled = true;

    this.mode = 'orbit';                 // 'orbit' | 'fly'

    // ── orbit state ─────────────────────────────────────────────────────────
    this.target = new THREE.Vector3(0, 1.5, 0);       // current (damped) pivot
    this._targetGoal = this.target.clone();           // where the pivot wants to be

    this.minDistance = 0.6;
    this.maxDistance = 400;
    this.minPolar = 0.03;
    this.maxPolar = Math.PI - 0.12;

    this._sph = new THREE.Spherical(24, 1.05, 0.9);   // current
    this._sphGoal = this._sph.clone();                // desired

    this.orbitSpeed = 0.0042;
    this.panSpeed = 1.0;
    this.zoomSpeed = 0.0011;
    this.rotateDamping = 14;
    this.zoomDamping = 11;
    this.panDamping = 16;

    // ── fly state ───────────────────────────────────────────────────────────
    this.yaw = 0;
    this.pitch = 0;
    this._yawGoal = 0;
    this._pitchGoal = 0;
    this.flySpeed = 12;
    this.flyDamping = 11;
    this.lookSpeed = 0.0026;
    this._vel = new THREE.Vector3();
    this._flyFocus = null;               // Vector3 goal position when focus() is used in fly mode

    // ── input state ─────────────────────────────────────────────────────────
    this.keys = new Set();
    this._btn = -1;                      // active drag button (1 middle, 2 right)
    this._dragMode = null;               // 'orbit' | 'pan' | 'look'
    this._lastX = 0;
    this._lastY = 0;
    this._shift = false;
    this._ctrl = false;

    // scratch
    this._v = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._panOffset = new THREE.Vector3();
    this._q = new THREE.Quaternion();
    this._e = new THREE.Euler(0, 0, 0, 'YXZ');

    this._syncFromCamera();
    this._bind();
  }

  // ── public API ────────────────────────────────────────────────────────────

  setMode(mode) {
    if (mode !== 'orbit' && mode !== 'fly') return this.mode;
    if (mode === this.mode) return this.mode;

    if (mode === 'fly') {
      // carry the current view over into euler angles
      this._e.setFromQuaternion(this.camera.quaternion, 'YXZ');
      this.yaw = this._yawGoal = this._e.y;
      this.pitch = this._pitchGoal = THREE.MathUtils.clamp(this._e.x, -HALF_PI + 0.01, HALF_PI - 0.01);
      this._vel.set(0, 0, 0);
      this._flyFocus = null;
    } else {
      // put the orbit pivot in front of wherever we are looking
      const dist = THREE.MathUtils.clamp(this._sph.radius, 4, 30);
      this.camera.getWorldDirection(this._v);
      this._targetGoal.copy(this.camera.position).addScaledVector(this._v, dist);
      this.target.copy(this._targetGoal);
      this._v2.copy(this.camera.position).sub(this.target);
      this._sph.setFromVector3(this._v2);
      this._sph.phi = THREE.MathUtils.clamp(this._sph.phi, this.minPolar, this.maxPolar);
      this._sphGoal.copy(this._sph);
    }

    this.mode = mode;
    this._dragMode = null;
    this._btn = -1;
    return this.mode;
  }

  toggleMode() { return this.setMode(this.mode === 'orbit' ? 'fly' : 'orbit'); }

  /** Smoothly bring the given world point into view. */
  focus(v) {
    if (!v) return;
    const p = (v.isVector3 ? v : new THREE.Vector3(v.x || 0, v.y || 0, v.z || 0));
    if (this.mode === 'orbit') {
      this._targetGoal.copy(p);
      this._sphGoal.radius = THREE.MathUtils.clamp(this._sphGoal.radius, this.minDistance, 45);
    } else {
      // back off along the current view direction and aim at the point
      this._v.copy(this.camera.position).sub(p);
      let d = this._v.length();
      if (d < 0.001) { this._v.set(0, 0.4, 1); d = 1; }
      this._v.normalize();
      const want = THREE.MathUtils.clamp(d, 4, 18);
      this._flyFocus = p.clone().addScaledVector(this._v, want);
      const dir = this._v.clone().negate();
      this._yawGoal = Math.atan2(-dir.x, -dir.z);
      this._pitchGoal = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1)), -HALF_PI + 0.01, HALF_PI - 0.01);
      this._vel.set(0, 0, 0);
    }
  }

  /** Current orbit distance (or distance to the fly focus). */
  get distance() { return this._sph.radius; }
  set distance(d) { this._sphGoal.radius = THREE.MathUtils.clamp(d, this.minDistance, this.maxDistance); }

  update(dt) {
    const d = Math.min(Math.max(dt || 0, 0), 0.1);
    if (this.mode === 'orbit') this._updateOrbit(d);
    else this._updateFly(d);
  }

  dispose() {
    const el = this.domElement;
    el.removeEventListener('pointerdown', this._onPointerDown);
    el.removeEventListener('wheel', this._onWheel);
    el.removeEventListener('contextmenu', this._onContextMenu);
    window.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
  }

  // ── modes ─────────────────────────────────────────────────────────────────

  _updateOrbit(dt) {
    const kr = damp(this.rotateDamping, dt);
    const kz = damp(this.zoomDamping, dt);
    const kp = damp(this.panDamping, dt);

    this._sphGoal.phi = THREE.MathUtils.clamp(this._sphGoal.phi, this.minPolar, this.maxPolar);
    this._sphGoal.radius = THREE.MathUtils.clamp(this._sphGoal.radius, this.minDistance, this.maxDistance);

    this._sph.theta += (this._sphGoal.theta - this._sph.theta) * kr;
    this._sph.phi += (this._sphGoal.phi - this._sph.phi) * kr;
    this._sph.radius += (this._sphGoal.radius - this._sph.radius) * kz;
    this._sph.makeSafe();

    this.target.lerp(this._targetGoal, kp);

    this._v.setFromSpherical(this._sph);
    this.camera.position.copy(this.target).add(this._v);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.target);
  }

  _updateFly(dt) {
    const kl = damp(22, dt);
    this.yaw += (this._yawGoal - this.yaw) * kl;
    this.pitch += (this._pitchGoal - this.pitch) * kl;

    this._e.set(this.pitch, this.yaw, 0, 'YXZ');
    this.camera.quaternion.setFromEuler(this._e);

    // desired velocity from the keyboard
    let fwd = 0, right = 0, up = 0;
    if (this.enabled) {
      if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fwd += 1;
      if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fwd -= 1;
      if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) right += 1;
      if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) right -= 1;
      if (this.keys.has('KeyE')) up += 1;
      if (this.keys.has('KeyQ')) up -= 1;
    }

    const moving = (fwd !== 0 || right !== 0 || up !== 0);
    if (moving) this._flyFocus = null;

    let speed = this.flySpeed;
    if (this._shift) speed *= 3.2;
    if (this._ctrl) speed *= 0.28;

    this._v.set(0, 0, 0);
    if (moving) {
      this._v2.set(0, 0, -1).applyQuaternion(this.camera.quaternion).multiplyScalar(fwd);
      this._v.add(this._v2);
      this._v2.set(1, 0, 0).applyQuaternion(this.camera.quaternion).multiplyScalar(right);
      this._v.add(this._v2);
      this._v.y += up;
      if (this._v.lengthSq() > EPS) this._v.normalize().multiplyScalar(speed);
    }

    const kv = damp(this.flyDamping, dt);
    this._vel.lerp(this._v, kv);
    if (this._vel.lengthSq() < 1e-6) this._vel.set(0, 0, 0);
    this.camera.position.addScaledVector(this._vel, dt);

    // smooth glide toward a focus() request while there is no manual input
    if (this._flyFocus) {
      const kf = damp(6, dt);
      this.camera.position.lerp(this._flyFocus, kf);
      if (this.camera.position.distanceToSquared(this._flyFocus) < 0.0025) this._flyFocus = null;
    }

    // keep the orbit pivot roughly sensible so a mode switch is not jarring
    this.camera.getWorldDirection(this._v2);
    this._targetGoal.copy(this.camera.position).addScaledVector(this._v2, 10);
    this.target.copy(this._targetGoal);
  }

  // ── input plumbing ────────────────────────────────────────────────────────

  _bind() {
    const el = this.domElement;

    this._onPointerDown = (e) => {
      if (!this.enabled) return;
      if (isUIEvent(e)) return;
      if (e.button === 0) return;                 // LEFT stays free for the tools
      if (this._btn !== -1) return;

      this._btn = e.button;
      this._shift = e.shiftKey;
      this._ctrl = e.ctrlKey;
      this._lastX = e.clientX;
      this._lastY = e.clientY;

      if (this.mode === 'fly') {
        this._dragMode = (e.button === 2) ? 'look' : 'pan';
      } else if (e.button === 2) {
        this._dragMode = e.shiftKey ? 'pan' : 'orbit';
      } else if (e.button === 1) {
        this._dragMode = 'pan';
      }
      // middle-click would otherwise start autoscroll on some browsers
      if (e.button === 1) e.preventDefault();
    };

    this._onPointerMove = (e) => {
      if (this._btn === -1) return;
      if (!this.enabled) { this._btn = -1; this._dragMode = null; return; }

      const dx = e.clientX - this._lastX;
      const dy = e.clientY - this._lastY;
      this._lastX = e.clientX;
      this._lastY = e.clientY;
      if (dx === 0 && dy === 0) return;

      if (this._dragMode === 'orbit') {
        this._sphGoal.theta -= dx * this.orbitSpeed;
        this._sphGoal.phi -= dy * this.orbitSpeed;
        this._sphGoal.phi = THREE.MathUtils.clamp(this._sphGoal.phi, this.minPolar, this.maxPolar);
      } else if (this._dragMode === 'pan') {
        this._pan(dx, dy);
      } else if (this._dragMode === 'look') {
        this._yawGoal -= dx * this.lookSpeed;
        this._pitchGoal -= dy * this.lookSpeed;
        this._pitchGoal = THREE.MathUtils.clamp(this._pitchGoal, -HALF_PI + 0.02, HALF_PI - 0.02);
        this._flyFocus = null;
      }
    };

    this._onPointerUp = (e) => {
      if (e && e.type === 'pointerup' && e.button !== this._btn) return;
      this._btn = -1;
      this._dragMode = null;
    };

    this._onWheel = (e) => {
      if (!this.enabled) return;
      if (isUIEvent(e)) return;
      e.preventDefault();

      // normalise across deltaMode (pixel / line / page)
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 16;
      else if (e.deltaMode === 2) delta *= 400;

      if (this.mode === 'fly') {
        this.flySpeed = THREE.MathUtils.clamp(this.flySpeed * Math.exp(-delta * 0.0012), 1, 220);
      } else {
        this._sphGoal.radius = THREE.MathUtils.clamp(
          this._sphGoal.radius * Math.exp(delta * this.zoomSpeed),
          this.minDistance, this.maxDistance);
      }
    };

    this._onContextMenu = (e) => { e.preventDefault(); };

    this._onKeyDown = (e) => {
      if (isUIEvent(e)) return;
      this._shift = e.shiftKey;
      this._ctrl = e.ctrlKey;
      if (!this.enabled) return;
      this.keys.add(e.code);
      if (e.code === 'KeyV' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
        this.toggleMode();
      }
    };

    this._onKeyUp = (e) => {
      this._shift = e.shiftKey;
      this._ctrl = e.ctrlKey;
      this.keys.delete(e.code);
    };

    this._onBlur = () => {
      this.keys.clear();
      this._btn = -1;
      this._dragMode = null;
      this._shift = false;
      this._ctrl = false;
    };

    el.addEventListener('pointerdown', this._onPointerDown);
    el.addEventListener('wheel', this._onWheel, { passive: false });
    el.addEventListener('contextmenu', this._onContextMenu);
    window.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    window.addEventListener('pointercancel', this._onPointerUp);
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
  }

  // screen-space pan that keeps the world point under the cursor roughly fixed
  _pan(dx, dy) {
    const el = this.domElement;
    const h = (el.clientHeight || window.innerHeight || 1);

    let scale;
    if (this.camera.isPerspectiveCamera) {
      const dist = this._sph.radius;
      scale = 2 * dist * Math.tan((this.camera.fov * 0.5) * THREE.MathUtils.DEG2RAD) / h;
    } else {
      scale = 1 / h;
    }
    scale *= this.panSpeed;

    this._panOffset.set(0, 0, 0);

    // left/right — camera X axis
    this._v.setFromMatrixColumn(this.camera.matrix, 0).multiplyScalar(-dx * scale);
    this._panOffset.add(this._v);

    // up/down — camera Y axis
    this._v.setFromMatrixColumn(this.camera.matrix, 1).multiplyScalar(dy * scale);
    this._panOffset.add(this._v);

    if (this.mode === 'orbit') {
      this._targetGoal.add(this._panOffset);
    } else {
      this.camera.position.add(this._panOffset);
      this._flyFocus = null;
    }
  }

  _syncFromCamera() {
    this._v.copy(this.camera.position).sub(this.target);
    if (this._v.lengthSq() < EPS) this._v.set(0, 6, 14);
    this._sph.setFromVector3(this._v);
    this._sph.phi = THREE.MathUtils.clamp(this._sph.phi, this.minPolar, this.maxPolar);
    this._sph.radius = THREE.MathUtils.clamp(this._sph.radius, this.minDistance, this.maxDistance);
    this._sphGoal.copy(this._sph);
    this._targetGoal.copy(this.target);

    this._e.setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.yaw = this._yawGoal = this._e.y;
    this.pitch = this._pitchGoal = THREE.MathUtils.clamp(this._e.x, -HALF_PI + 0.01, HALF_PI - 0.01);
  }
}

export default CameraController;
