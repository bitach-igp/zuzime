// T-1923 (REQ-PAY-014): one phone number from the system's picker. The system lets the app read the one chosen row for this one time;
// the app has no access to the address book, keeps nothing and writes no log.
package com.zuzime.contactpicker

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.provider.ContactsContract.CommonDataKinds.Phone
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val FIRST_REQUEST_CODE = 0x5a00
private const val UNAVAILABLE = "ERR_PICKER_UNAVAILABLE"

class ContactPickerModule : Module() {
  // The pick that waits for its result. The module outlives the activity, so a recreated activity's result still finds it.
  // After the process is killed there is none, and a late result is ignored.
  private var pending: Promise? = null
  private var picks = 0
  private var requestCode = 0

  override fun definition() = ModuleDefinition {
    Name("ContactPicker")

    // Answers `{ name, phone }`, or null when the picker closes without a choice.
    AsyncFunction("pickPhone") { promise: Promise ->
      // An earlier pick the app stopped waiting for ends here.
      pending?.resolve(null)
      pending = null
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject(UNAVAILABLE, "No screen can show the picker", null)
        return@AsyncFunction
      }
      picks = (picks + 1) % 256
      requestCode = FIRST_REQUEST_CODE + picks
      pending = promise
      try {
        activity.startActivityForResult(Intent(Intent.ACTION_PICK, Phone.CONTENT_URI), requestCode)
      } catch (e: ActivityNotFoundException) {
        pending = null
        promise.reject(UNAVAILABLE, "No app can show the picker", null)
      } catch (e: SecurityException) {
        pending = null
        promise.reject(UNAVAILABLE, "The picker cannot be opened", null)
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, payload ->
      val promise = pending
      if (promise != null && payload.requestCode == requestCode) {
        pending = null
        val uri = payload.data?.data
        if (payload.resultCode != Activity.RESULT_OK || uri == null) {
          promise.resolve(null)
        } else {
          try {
            promise.resolve(row(uri))
          } catch (e: Exception) {
            // A row that cannot be read is a pick with nothing chosen. The exception's text could name the row, so it goes nowhere.
            promise.resolve(null)
          }
        }
      }
    }
  }

  // The name and the number of the chosen row, and no other column.
  private fun row(uri: Uri): Map<String, String>? {
    val resolver = appContext.reactContext?.contentResolver ?: return null
    return resolver.query(uri, arrayOf(Phone.DISPLAY_NAME, Phone.NUMBER), null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) mapOf("name" to (cursor.getString(0) ?: ""), "phone" to (cursor.getString(1) ?: "")) else null
    }
  }
}
