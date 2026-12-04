/**
 * Server error / problem messages (English, from the customer-facing APIs)
 * shown in the customer's language on the storefront and the login /
 * sign-up pages. The APIs keep returning English (logs, staff screens, other
 * callers) — the browser translates what it shows when the locale is Vietnamese.
 *
 * Unknown messages are shown as they are. When an API gets a new customer-
 * facing message, add it here.
 */

type Rule = [RegExp, string | ((m: RegExpExecArray) => string)];

const EXACT: Record<string, string> = {
  // generic
  "Not authenticated": "Phiên đăng nhập đã hết hạn — vui lòng đăng nhập lại",
  "Unauthorized": "Phiên đăng nhập đã hết hạn — vui lòng đăng nhập lại",
  "Forbidden": "Bạn không có quyền thực hiện thao tác này",
  "Internal server error": "Lỗi hệ thống — vui lòng thử lại sau",
  "Network error": "Lỗi kết nối mạng — vui lòng thử lại",
  "Failed": "Không thành công — vui lòng thử lại",
  "An error occurred": "Đã xảy ra lỗi — vui lòng thử lại",
  "Invalid request": "Yêu cầu không hợp lệ",
  "Failed to load": "Không tải được dữ liệu",
  "Failed to load products": "Không tải được danh sách sản phẩm",
  "Failed to look up products": "Không tra cứu được sản phẩm",
  "codes is required": "Chưa có mã sản phẩm nào",
  // orders
  "Missing required fields: lines": "Giỏ hàng chưa có sản phẩm",
  "Failed to create order": "Không tạo được đơn hàng — vui lòng thử lại",
  "Order submission failed": "Gửi đơn hàng không thành công — vui lòng thử lại",
  "Failed to list orders": "Không tải được danh sách đơn hàng",
  "Invalid order ID": "Mã đơn hàng không hợp lệ",
  "Order not found": "Không tìm thấy đơn hàng",
  "This order has already been pushed to SAP and can no longer be edited": "Đơn hàng đã được chuyển vào SAP, không thể chỉnh sửa nữa",
  "This order has already been pushed to SAP and can no longer be cancelled here": "Đơn hàng đã được chuyển vào SAP, không thể hủy tại đây",
  "The contact phone and email can only be changed by our staff": "Số điện thoại và email liên hệ chỉ nhân viên công ty mới được thay đổi",
  "No valid fields to update": "Không có thông tin nào để cập nhật",
  "Failed to save the order": "Không lưu được đơn hàng — vui lòng thử lại",
  "Failed to save": "Không lưu được — vui lòng thử lại",
  "Failed to send": "Không gửi được — vui lòng thử lại",
  "Failed to cancel order": "Không hủy được đơn hàng — vui lòng thử lại",
  "Failed to respond": "Không gửi được phản hồi — vui lòng thử lại",
  "message is required": "Vui lòng nhập nội dung tin nhắn",
  "Keep at least one item on the order — use Cancel Order to cancel it": "Đơn hàng phải còn ít nhất một sản phẩm — dùng “Hủy đơn hàng” nếu muốn hủy",
  "This order is AR Approved": "Đơn hàng đã được kế toán duyệt",
  "This order is already in SAP (Adm Confirmed)": "Đơn hàng đã được chuyển vào SAP",
  "Some lines can't be saved":"Một số dòng không lưu được",
  "Enter a contact phone": "Vui lòng nhập số điện thoại liên hệ",
  "This account was blocked, please contact Admin 0908404678 to enable account again.": "Tài khoản đã bị khóa, vui lòng liên hệ Admin 0908404678 để mở lại tài khoản.",
  // account / password
  "Failed to change password": "Không đổi được mật khẩu — vui lòng thử lại",
  "currentPassword and newPassword are required": "Vui lòng nhập mật khẩu hiện tại và mật khẩu mới",
  "New password must be at least 6 characters": "Mật khẩu mới phải có ít nhất 6 ký tự",
  "Password must be at least 6 characters": "Mật khẩu phải có ít nhất 6 ký tự",
  "Password must be at least 6 characters and include both letters and numbers (e.g. Minhviet2026)": "Mật khẩu phải có ít nhất 6 ký tự, gồm cả chữ và số (ví dụ Minhviet2026)",
  "Account not found": "Không tìm thấy tài khoản",
  "Current password is incorrect": "Mật khẩu hiện tại không đúng",
  "resetToken and newPassword are required": "Vui lòng nhập mật khẩu mới",
  "Reset link has expired — please request a new code": "Mã đặt lại mật khẩu đã hết hạn — vui lòng yêu cầu mã mới",
  "Invalid reset token": "Mã đặt lại mật khẩu không hợp lệ — vui lòng yêu cầu mã mới",
  "Failed to reset password": "Không đặt lại được mật khẩu — vui lòng thử lại",
  "Reset failed": "Không đặt lại được mật khẩu — vui lòng thử lại",
  "Password has been reset successfully": "Đặt lại mật khẩu thành công",
  // login / identify / sign-up / OTP
  "Login failed": "Đăng nhập không thành công",
  "Too many failed logins from this network — please wait and try again later.": "Đăng nhập sai quá nhiều lần từ mạng này — vui lòng chờ và thử lại sau.",
  "Identifier and password are required": "Vui lòng nhập tài khoản và mật khẩu",
  "Identifier is required": "Vui lòng nhập email, số điện thoại hoặc mã số thuế",
  "Account is disabled": "Tài khoản đã bị vô hiệu hóa",
  "Account is pending admin approval": "Tài khoản đang chờ quản trị viên duyệt",
  "Account registration was rejected": "Đăng ký tài khoản đã bị từ chối",
  "Failed to check account": "Không kiểm tra được tài khoản — vui lòng thử lại",
  "Failed to send OTP": "Không gửi được mã OTP — vui lòng thử lại",
  "Email is required": "Vui lòng nhập email",
  "Invalid email format": "Email không đúng định dạng",
  "Email, code, and purpose are required": "Vui lòng nhập email và mã OTP",
  "Invalid purpose": "Yêu cầu không hợp lệ",
  "Signup failed": "Đăng ký không thành công — vui lòng thử lại",
  "Full name is required": "Vui lòng nhập họ tên",
  "Email is required for a new customer": "Khách hàng mới cần nhập email",
  "Enter one valid email address": "Vui lòng nhập một địa chỉ email hợp lệ",
  "Email must be verified via OTP": "Email cần được xác thực bằng mã OTP",
  "Email already registered": "Email đã được đăng ký",
  "Phone number already registered": "Số điện thoại đã được đăng ký",
  "MST code already registered": "Mã số thuế đã được đăng ký",
  "This SAP customer already has a portal account": "Khách hàng này đã có tài khoản trên cổng đặt hàng",
  "Email is too long (max 100 characters)": "Email quá dài (tối đa 100 ký tự)",
  "This account is already registered": "Tài khoản này đã được đăng ký",
  "A Business Partner already exists for this tax code": "Đã có khách hàng với mã số thuế này",
  "email, phone, mstCode, or cardCode is required": "Vui lòng nhập email, số điện thoại hoặc mã số thuế",
  "Failed to lookup business partner": "Không tra cứu được thông tin khách hàng",
};

const RULES: Rule[] = [
  [/^Too many wrong passwords — this account is locked\. Try again in (\d+) minutes?\.$/, (m) => `Nhập sai mật khẩu quá nhiều lần — tài khoản tạm khóa. Vui lòng thử lại sau ${m[1]} phút.`],
  [/^Order is already (\w+)$/, (m) => `Đơn hàng đã ở trạng thái ${STATUS_VI[m[1]] ?? m[1]}`],
  [/^Too many codes \(max (\d+)\)$/, (m) => `Quá nhiều mã sản phẩm (tối đa ${m[1]})`],
  [/^At most (\d+) items per order$/, (m) => `Mỗi đơn hàng tối đa ${m[1]} sản phẩm`],
  [/^(.+) — it can no longer be edited here$/, (m) => `${localizeError(m[1], "vi")} — không thể chỉnh sửa tại đây nữa`],
  [/^Bill-to address "(.*)" is not one of this customer's addresses$/, (m) => `Địa chỉ xuất hóa đơn "${m[1]}" không có trong danh sách địa chỉ của khách hàng`],
  [/^Ship-to address "(.*)" is not one of this customer's addresses$/, (m) => `Địa chỉ giao hàng "${m[1]}" không có trong danh sách địa chỉ của khách hàng`],
  [/^"(.*)" is not a valid email address$/, (m) => `"${m[1]}" không phải là địa chỉ email hợp lệ`],
  // order edit line problems ("<ItemCode>: …")
  [/^(\S+): brand (.+) — this order is brand (.+); create a new order for it$/, (m) => `${m[1]}: nhãn hàng ${m[2]} — đơn hàng này là nhãn hàng ${m[3]}; vui lòng tạo đơn hàng mới cho sản phẩm này`],
  [/^(\S+): not available for this customer in the selected warehouse$/, (m) => `${m[1]}: sản phẩm không có sẵn cho khách hàng tại kho đã chọn`],
  [/^(\S+): quantity must be a whole number above 0$/, (m) => `${m[1]}: số lượng phải là số nguyên lớn hơn 0`],
];

const STATUS_VI: Record<string, string> = {
  cancelled: "đã hủy", submitted: "đã gửi", confirmed: "đã xác nhận", processing: "đang xử lý", delivered: "đã giao", completed: "hoàn tất",
};

/** The message in the user's language (Vietnamese translations; English is returned as is). */
export function localizeError(message: string | null | undefined, locale: string): string {
  const msg = String(message ?? "").trim();
  if (!msg || locale !== "vi") return msg;
  if (EXACT[msg]) return EXACT[msg];
  for (const [rx, out] of RULES) {
    const m = rx.exec(msg);
    if (m) return typeof out === "string" ? out : out(m);
  }
  return msg;
}
