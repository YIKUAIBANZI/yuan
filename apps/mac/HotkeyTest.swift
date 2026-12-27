// 组合键字符串解析的测试。跑法：apps/mac/test.sh（build.sh 开头也会跑）。
import Carbon
import Foundation

@main enum HotkeyTest {
  static var failed = 0
  static func check(_ ok: Bool, _ what: String) {
    if !ok { failed += 1; print("FAIL \(what)") }
  }
  static func parsed(_ text: String) -> Hotkey? { try? Hotkey(text) }
  static func reason(_ text: String) -> String? {
    do { _ = try Hotkey(text); return nil } catch { return (error as! HotkeyError).reason }
  }

  static func main() {
    // 约定里的两个例子，和默认键。
    check(parsed("Alt+Space")?.keyCode == UInt32(kVK_Space), "Alt+Space 的键")
    check(parsed("Alt+Space")?.modifiers == UInt32(optionKey), "Alt+Space 的修饰键")
    check(parsed("Meta+Shift+Y")?.keyCode == UInt32(kVK_ANSI_Y), "Meta+Shift+Y 的键")
    check(parsed("Meta+Shift+Y")?.modifiers == UInt32(cmdKey | shiftKey), "Meta+Shift+Y 的修饰键")
    check(parsed(defaultHotkey)?.text == defaultHotkey, "默认键解析得了，写法就是规范写法")

    // 规范写法：修饰键按 ⌃⌥⇧⌘ 排，顺序不同的是同一个键。
    check(parsed("Meta+Shift+Alt+Control+K")?.text == "Control+Alt+Shift+Meta+K", "修饰键排成 ⌃⌥⇧⌘")
    check(parsed("Shift+Meta+Y") == parsed("Meta+Shift+Y"), "修饰键顺序不影响相等")
    check(parsed("Meta+Meta+Y") == parsed("Meta+Y"), "修饰键写两遍不算错")

    // 键名：小写字母、KeyboardEvent.code 的写法、功能键、方向键、标点。
    check(parsed("Meta+y")?.text == "Meta+Y", "小写字母转大写")
    check(parsed("Meta+KeyY") == parsed("Meta+Y"), "认 KeyY")
    check(parsed("Control+Digit1") == parsed("Control+1"), "认 Digit1")
    check(parsed("Control+1")?.keyCode == UInt32(kVK_ANSI_1), "数字键")
    check(parsed("Alt+F5")?.keyCode == UInt32(kVK_F5), "F5")
    check(parsed("Alt+F20")?.keyCode == UInt32(kVK_F20), "F20")
    check(parsed("Meta+ArrowLeft")?.keyCode == UInt32(kVK_LeftArrow), "方向键")
    check(parsed("Meta+Backspace")?.keyCode == UInt32(kVK_Delete), "Backspace 是退格")
    check(parsed("Meta+Delete")?.keyCode == UInt32(kVK_ForwardDelete), "Delete 是向前删")
    check(parsed("Control+Backquote")?.keyCode == UInt32(kVK_ANSI_Grave), "标点用 code 的叫法")

    // 不认的，和不让用的。
    check(reason("Y") == "要带上 ⌘、⌥ 或 ⌃", "没有修饰键")
    check(reason("Shift+Y") == "要带上 ⌘、⌥ 或 ⌃", "只有 Shift")
    check(reason("F5") == "要带上 ⌘、⌥ 或 ⌃", "功能键也要修饰键")
    check(reason("") == "认不出这个组合键", "空串")
    check(reason("Meta+") == "认不出这个组合键", "缺键名")
    check(reason("Meta+Shift") == "认不出这个组合键", "最后一个是修饰键")
    check(reason("Cmd+Y") == "认不出这个组合键", "不认识的修饰键")
    check(reason("meta+Y") == "认不出这个组合键", "修饰键分大小写")
    check(reason("Meta+F21") == "认不出这个组合键", "没有的键")
    check(reason("Meta+Keyboard") == "认不出这个组合键", "Key 开头的长词不当成字母")
    check(reason("Meta+space") == "认不出这个组合键", "有名字的键分大小写")

    print(failed == 0 ? "hotkey tests ok" : "hotkey tests: \(failed) failed")
    exit(failed == 0 ? 0 : 1)
  }
}
