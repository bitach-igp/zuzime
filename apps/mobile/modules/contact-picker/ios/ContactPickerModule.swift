// T-1923 (REQ-PAY-014): one phone number from the system's contact picker. The picker runs outside the app: the app gets the chosen
// number and its display name, has no access to the address book, shows no prompt, keeps nothing and writes no log.
import ContactsUI
import ExpoModulesCore
import UIKit

// The key of the delegate on its picker.
private var delegateKey: UInt8 = 0

public class ContactPickerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ContactPicker")

    // Answers `{ name, phone }`, or null when the picker leaves without a choice.
    AsyncFunction("pickPhone") { (promise: Promise) in
      guard let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.reject("ERR_PICKER_UNAVAILABLE", "No screen can show the picker")
        return
      }
      let delegate = PickerDelegate { row in promise.resolve(row) }
      let picker = CNContactPickerViewController()
      picker.displayedPropertyKeys = [CNContactPhoneNumbersKey]
      picker.predicateForEnablingContact = NSPredicate(format: "phoneNumbers.@count > 0")
      // A contact opens its numbers; the choice is one number, never the whole contact.
      picker.predicateForSelectionOfContact = NSPredicate(value: false)
      picker.delegate = delegate
      picker.modalPresentationStyle = .pageSheet
      picker.presentationController?.delegate = delegate
      // The picker holds its delegate, so a picker that goes away with no delegate call ends the pick too (`deinit`).
      objc_setAssociatedObject(picker, &delegateKey, delegate, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
      presenter.present(picker, animated: true)
    }
    .runOnQueue(.main)
  }
}

// Answers once: the first of a choice, a close, a swipe down, or the picker being released.
private final class PickerDelegate: NSObject, CNContactPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private var answer: (([String: String]?) -> Void)?

  init(answer: @escaping ([String: String]?) -> Void) {
    self.answer = answer
  }

  deinit {
    finish(nil)
  }

  private func finish(_ row: [String: String]?) {
    let pending = answer
    answer = nil
    pending?(row)
  }

  func contactPicker(_ picker: CNContactPickerViewController, didSelect contactProperty: CNContactProperty) {
    guard let number = contactProperty.value as? CNPhoneNumber else {
      finish(nil)
      return
    }
    let name = CNContactFormatter.string(from: contactProperty.contact, style: .fullName) ?? ""
    finish(["name": name, "phone": number.stringValue])
  }

  func contactPickerDidCancel(_ picker: CNContactPickerViewController) {
    finish(nil)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(nil)
  }
}
