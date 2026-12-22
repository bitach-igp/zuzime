// The local Expo module `contact-picker` (T-1923): the phone's own picker of one phone number. Only `src/native-bindings.native.ts`
// imports this file. A build without the native code answers `null`.
import { requireOptionalNativeModule } from 'expo';
import type { ContactPickerModule } from '../../src/native-contact-picker.ts';

export default requireOptionalNativeModule<ContactPickerModule>('ContactPicker');
