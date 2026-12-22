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
      let delegate = PickerDelegate(PickAnswer { row in promise.resolve(row) })
      let picker = CNContactPickerViewController()
      picker.displayedPropertyKeys = [CNContactPhoneNumbersKey]
      picker.predicateForEnablingContact = NSPredicate(format: "phoneNumbers.@count > 0")
      // A contact opens its numbers; the choice is one number, never the whole contact.
      picker.predicateForSelectionOfContact = NSPredicate(value: false)
      picker.delegate = delegate
      picker.modalPresentationStyle = .pageSheet
      picker.presentationController?.delegate = delegate
      // The picker holds its delegate, so a picker that goes away with no delegate call ends the pick too (`PickAnswer`).
      objc_setAssociatedObject(picker, &delegateKey, delegate, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
      presenter.present(picker, animated: true)
    }
    .runOnQueue(.main)
  }
}

// Answers once: the first row given, or nothing when it is released first. It adopts no UIKit protocol, so its `deinit` is not tied
// to the main actor.
private final class PickAnswer {
  private var pending: (([String: String]?) -> Void)?

  init(_ pending: @escaping ([String: String]?) -> Void) {
    self.pending = pending
  }

  deinit {
    give(nil)
  }

  func give(_ row: [String: String]?) {
    let answer = pending
    pending = nil
    answer?(row)
  }
}

// A choice, a close and a swipe down each answer; a picker that is released releases this, and with it the answer.
private final class PickerDelegate: NSObject, CNContactPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private let answer: PickAnswer

  init(_ answer: PickAnswer) {
    self.answer = answer
  }

  func contactPicker(_ picker: CNContactPickerViewController, didSelect contactProperty: CNContactProperty) {
    guard let number = contactProperty.value as? CNPhoneNumber else {
      answer.give(nil)
      return
    }
    // The formatter raises on a contact without its name keys, which Swift cannot catch: then the number goes without a name.
    let contact = contactProperty.contact
    let name = contact.areKeysAvailable([CNContactFormatter.descriptorForRequiredKeys(for: .fullName)])
      ? CNContactFormatter.string(from: contact, style: .fullName) ?? ""
      : ""
    answer.give(["name": name, "phone": number.stringValue])
  }

  func contactPickerDidCancel(_ picker: CNContactPickerViewController) {
    answer.give(nil)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    answer.give(nil)
  }
}
