// 全局快捷键：组合键字符串的解析、向系统注册、存在本机。
// 写法是看板和壳约定的：修饰键 Control、Alt、Shift、Meta 用加号连，最后是键名，如 Alt+Shift+Space、Meta+Shift+Y。
import Carbon
import Foundation

struct HotkeyError: Error { let reason: String }

struct Hotkey: Equatable {
  let keyCode: UInt32
  let modifiers: UInt32 // Carbon 的修饰键位
  let text: String      // 规范写法：修饰键按 ⌃⌥⇧⌘ 的顺序，看板照着这个顺序画就行

  static let modifierBits: [(name: String, bit: Int)] = [("Control", controlKey), ("Alt", optionKey), ("Shift", shiftKey), ("Meta", cmdKey)]

  // 键名：字母、数字、F1–F20、几个有名字的键；标点用 KeyboardEvent.code 的叫法。键码是键盘上的位置，不随输入法变。
  static let keyCodes: [String: Int] = {
    var t: [String: Int] = [
      "A": kVK_ANSI_A, "B": kVK_ANSI_B, "C": kVK_ANSI_C, "D": kVK_ANSI_D, "E": kVK_ANSI_E, "F": kVK_ANSI_F, "G": kVK_ANSI_G,
      "H": kVK_ANSI_H, "I": kVK_ANSI_I, "J": kVK_ANSI_J, "K": kVK_ANSI_K, "L": kVK_ANSI_L, "M": kVK_ANSI_M, "N": kVK_ANSI_N,
      "O": kVK_ANSI_O, "P": kVK_ANSI_P, "Q": kVK_ANSI_Q, "R": kVK_ANSI_R, "S": kVK_ANSI_S, "T": kVK_ANSI_T, "U": kVK_ANSI_U,
      "V": kVK_ANSI_V, "W": kVK_ANSI_W, "X": kVK_ANSI_X, "Y": kVK_ANSI_Y, "Z": kVK_ANSI_Z,
      "0": kVK_ANSI_0, "1": kVK_ANSI_1, "2": kVK_ANSI_2, "3": kVK_ANSI_3, "4": kVK_ANSI_4,
      "5": kVK_ANSI_5, "6": kVK_ANSI_6, "7": kVK_ANSI_7, "8": kVK_ANSI_8, "9": kVK_ANSI_9,
      "Space": kVK_Space, "Enter": kVK_Return, "Tab": kVK_Tab, "Escape": kVK_Escape,
      "Backspace": kVK_Delete, "Delete": kVK_ForwardDelete,
      "ArrowUp": kVK_UpArrow, "ArrowDown": kVK_DownArrow, "ArrowLeft": kVK_LeftArrow, "ArrowRight": kVK_RightArrow,
      "Home": kVK_Home, "End": kVK_End, "PageUp": kVK_PageUp, "PageDown": kVK_PageDown,
      "Minus": kVK_ANSI_Minus, "Equal": kVK_ANSI_Equal, "BracketLeft": kVK_ANSI_LeftBracket, "BracketRight": kVK_ANSI_RightBracket,
      "Backslash": kVK_ANSI_Backslash, "Semicolon": kVK_ANSI_Semicolon, "Quote": kVK_ANSI_Quote,
      "Comma": kVK_ANSI_Comma, "Period": kVK_ANSI_Period, "Slash": kVK_ANSI_Slash, "Backquote": kVK_ANSI_Grave,
    ]
    let f = [kVK_F1, kVK_F2, kVK_F3, kVK_F4, kVK_F5, kVK_F6, kVK_F7, kVK_F8, kVK_F9, kVK_F10,
             kVK_F11, kVK_F12, kVK_F13, kVK_F14, kVK_F15, kVK_F16, kVK_F17, kVK_F18, kVK_F19, kVK_F20]
    for (i, code) in f.enumerated() { t["F\(i + 1)"] = code }
    return t
  }()

  init(_ text: String) throws {
    var parts = text.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
    var key = parts.removeLast()
    // 录制时手边是 KeyboardEvent.code，KeyY、Digit1 也认。
    if key.count == 4, key.hasPrefix("Key") { key = String(key.dropFirst(3)) }
    if key.count == 6, key.hasPrefix("Digit") { key = String(key.dropFirst(5)) }
    if key.count == 1 { key = key.uppercased() }
    var mods = 0
    for part in parts {
      guard let m = Hotkey.modifierBits.first(where: { $0.name == part }) else { throw HotkeyError(reason: "认不出这个组合键") }
      mods |= m.bit
    }
    guard let code = Hotkey.keyCodes[key] else { throw HotkeyError(reason: "认不出这个组合键") }
    // 只有 Shift 或什么都不带的组合会把平常打字吃掉。
    guard mods & (controlKey | optionKey | cmdKey) != 0 else { throw HotkeyError(reason: "要带上 ⌘、⌥ 或 ⌃") }
    keyCode = UInt32(code)
    modifiers = UInt32(mods)
    self.text = (Hotkey.modifierBits.filter { mods & $0.bit != 0 }.map(\.name) + [key]).joined(separator: "+")
  }
}

// 带空格的组合被各家聊天应用占满了（⌥Space 是 Today、Grok Bot、ChatGPT，⌥⇧Space 是 Gemini，⌃Space 是系统切输入法），
// ⌥ 加字母会吃掉打字，⌘⇧ 加字母常是应用里的快捷键。⌃⌥ 这一档没人用。
let defaultHotkey = "Control+Alt+Y"
private let storeKey = "hotkey"
private var hotkeyRef: EventHotKeyRef?
private(set) var currentHotkey: Hotkey?
private var onHotkey: () -> Void = {}

// 系统设置「键盘快捷键」里开着的那些（切输入法、聚焦、截屏……）。
func usedBySystem(_ key: Hotkey) -> Bool {
  var out: Unmanaged<CFArray>?
  CopySymbolicHotKeys(&out)
  let list = out!.takeRetainedValue() as! [[String: Any]]
  return list.contains {
    $0[kHISymbolicHotKeyEnabled as String] as? Bool == true
      && $0[kHISymbolicHotKeyCode as String] as? Int == Int(key.keyCode)
      && $0[kHISymbolicHotKeyModifiers as String] as? Int == Int(key.modifiers)
  }
}

// 新的注册上了才放掉旧的。独占注册：别的应用独占着同一个组合时系统才肯说被占了；
// 普通注册的应用（Electron 的都是）系统不报，这时元抢到这个键，对方的不再响。
private func activate(_ key: Hotkey) throws {
  if usedBySystem(key) { throw HotkeyError(reason: "被系统快捷键占了") }
  var new: EventHotKeyRef?
  let status = RegisterEventHotKey(key.keyCode, key.modifiers, EventHotKeyID(signature: 0x7975_616E, id: 1),
                                   GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &new)
  guard status == noErr else { throw HotkeyError(reason: "被别的应用占了") }
  if let hotkeyRef { UnregisterEventHotKey(hotkeyRef) }
  hotkeyRef = new
  currentHotkey = key
}

// 启动时调一次。存的是空串：主人不要快捷键；没存过用默认的。注册不上就当没设，不打扰。
func startHotkey(_ pressed: @escaping () -> Void) {
  onHotkey = pressed
  var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
  InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in onHotkey(); return noErr }, 1, &spec, nil, nil)
  let saved = UserDefaults.standard.string(forKey: storeKey) ?? defaultHotkey
  if !saved.isEmpty { try? activate(Hotkey(saved)) }
}

// nil 是不要快捷键。抛错时旧的照旧可用，存的也不动。
func setHotkey(_ text: String?) throws {
  guard let text else {
    if let hotkeyRef { UnregisterEventHotKey(hotkeyRef) }
    hotkeyRef = nil
    currentHotkey = nil
    UserDefaults.standard.set("", forKey: storeKey)
    return
  }
  let key = try Hotkey(text)
  if key != currentHotkey { try activate(key) }
  UserDefaults.standard.set(key.text, forKey: storeKey)
}
