# Deplao Connect AI

Dùng ChatGPT, Claude Code hoặc Google Antigravity bạn đã có làm trợ lý AI cho Deplao: gợi ý trả lời, khung AI, node AI
trong workflow, ứng dụng khác. Không cần API key, mỗi lượt trừ vào hạn mức gói của bạn. Có thêm trợ lý hỗ trợ khách hàng:
đọc thư mục dự án ở chế độ chỉ đọc và trả lời ngay trong hội thoại.

Cần Deplao 26.11.3 trở lên.

## Bắt đầu

1. Mở ứng dụng, chọn tài khoản bạn có: ChatGPT (gói Plus hoặc Pro), Claude Code (gói Pro trở lên, cài trên máy) hoặc
   Google Antigravity (gói Google miễn phí, AI Pro hoặc Ultra, cài Antigravity CLI trên máy).
2. Đăng nhập. ChatGPT: bấm "Continue with ChatGPT", hoàn tất trong trình duyệt. Claude Code, Google Antigravity: đăng
   nhập trong cửa sổ dòng lệnh ứng dụng mở ra. Chưa cài thì bấm "Cách cài".
3. Bấm "Tạo trợ lý". Trợ lý mới hiện trong Tích hợp → Trợ lý AI, chọn nó ở gợi ý trả lời, khung AI hoặc node AI.

Nên đặt **trợ lý dự phòng** cho trợ lý này (trong Deplao, trang trợ lý): khi hết lượt hoặc mất đăng nhập, Deplao tự
chuyển sang trợ lý dự phòng.

## Google Antigravity

- Cần Antigravity CLI (lệnh `agy`) bản 1.6.0 trở lên. Máy đã cài và đã đăng nhập thì dùng được ngay.
- Không chọn model thì ứng dụng tự chọn model có trong gói của bạn: model nhanh cho gợi ý trả lời, model kỹ hơn khi tra
  thư mục dự án. Mức suy nghĩ nằm trong tên model (Low, Medium, High).
- Thẻ kết nối hiện hạn mức 5 giờ và hạn mức tuần của gói. Hết hạn mức thì dừng, không dùng sang credit bạn đã mua.
- Theo điều khoản của Google, gói chỉ dành cho chủ gói. Nhân viên và phần mềm ngoài (API) không dùng được kết nối này, kể
  cả khi bạn bật dùng chung. Cân nhắc trước khi để nhiều người hỏi bot bằng gói này.
- Ảnh và PDF trong hội thoại gắn: Antigravity không đưa thẳng ảnh cho AI đang tra cứu, nên một phiên AI riêng xem từng
  tệp rồi kể lại bằng chữ (thường 5 đến 15 giây mỗi tệp, xem trong lúc đang tra). Cần thêm chi tiết nào thì AI hỏi lại
  phiên đó. Phiên này cũng tính vào hạn mức gói.
- Khi "Enable Telemetry" của Antigravity đang bật, Google được dùng nội dung trò chuyện để cải thiện sản phẩm. Tắt trong
  ứng dụng Antigravity (Settings, Account) hoặc gõ `/config` trong `agy`.
- Antigravity lưu mỗi cuộc trò chuyện trên máy. Ứng dụng tự xoá những cuộc do nó tạo: lượt thường và phiên xem ảnh
  xoá ngay sau khi trả lời, phiên của hội thoại gắn xoá sau 8 ngày không ai hỏi tiếp. Cuộc trò chuyện của riêng bạn không bị đụng tới.

## Trợ lý hỗ trợ khách hàng và hội thoại gắn

- **Trợ lý**: mỗi dự án một trợ lý, gồm Hướng dẫn cho AI, các thư mục dự án chỉ đọc (nhiều thư mục, mỗi thư mục có mô tả
  và các thư mục con được đọc), giới hạn lượt. AI chỉ thấy tên ngắn của thư mục, không thấy đường dẫn thật.
- **Tự kiểm tra**: trợ lý phải chặn hết 50 câu dò hỏi mẫu thì mới gắn được vào hội thoại.
- **Hội thoại gắn**: gắn một nhóm Telegram, Zalo hoặc Facebook (hoặc một chủ đề trong nhóm) với một trợ lý, gán vai trò
  cho từng thành viên (Khách hàng, Chăm sóc khách hàng, Kỹ thuật, Chủ); danh sách hiện tên, @username và ảnh đại diện.
  Người chưa có vai trò bị bỏ qua, trừ khi hội thoại bật "Cả nhóm gọi được bot khi tag tên" (chỉ có khi bot làm lúc được
  tag): khi đó ai tag tên bot cũng được trả lời như nhân viên chăm sóc khách hàng, tin không tag thì vẫn bỏ qua.
- Một cài đặt dùng cho nhiều hội thoại: ô chọn hội thoại có tìm kiếm (gõ không dấu cũng được), ảnh nhóm và chọn được
  nhiều hội thoại một lúc; hội thoại đã gắn thì được cập nhật theo, vẫn giữ vai trò đã có.
- Gắn được cả chat 1-1 (thẻ "Chat 1-1" trong ô chọn): như một nhóm hai người, người bên kia tag tên bot là được trả lời
  theo vai trò của họ; bot luôn trả lời bằng chính tài khoản đọc chat đó.
- Bot đọc cả các tin trước câu hỏi (chat 1-1: 24 giờ, 30 tin, 4 ảnh; nhóm: 1 giờ, 20 tin, 2 ảnh), nên chỉ cần "@bot xem
  lỗi khách vừa nhắn" là đủ, không phải trích từng tin.
- Bot trả lời ngay dưới tin gốc như một đồng nghiệp đang chat: một tin (tin "đang xử lý" đổi thành câu trả lời), lời tự
  nhiên, không khung mẫu. Cần giải thích cách một tính năng hoạt động thì vài gạch đầu dòng ngắn để nhân viên chăm sóc
  khách hàng tự nói lại với khách; thiếu thông tin thì hỏi lại tự nhiên; câu chào, cảm ơn hay chuyện phiếm thì đáp ngắn.
  Phần kỹ thuật chỉ hiện trong hội thoại toàn Kỹ thuật; hội thoại có nhân viên chăm sóc khách hàng hoặc khách thì gửi
  riêng cho bạn. Hội thoại có khách chờ bạn duyệt trong ứng dụng.
- Nhân viên kỹ thuật hỏi chi tiết (tệp nào, dòng bao nhiêu) trong hội thoại có nhân viên chăm sóc khách hàng cùng đọc:
  hội thoại chỉ thấy phần không kỹ thuật, kèm dòng "📩 Chi tiết kỹ thuật đã nhắn riêng cho …". Bot nhắn riêng cho người
  hỏi phần kỹ thuật viết như một công việc (vị trí tệp:dòng, đoạn mã, nguyên nhân, cách sửa) để copy đi sửa, gửi từ tài
  khoản đọc hội thoại. Bạn vẫn nhận bản ghi chú riêng như cũ.
- Trả lời ngắn, vừa đủ dùng: mặc định 1-3 câu; hỏi đúng/sai thì mở đầu "Đúng", "Không"; hỏi cách làm tối đa 4 bước; tìm
  lỗi thì một câu hướng nghi ngờ và tối đa 2 câu hỏi; giải thích cách hoạt động tối đa 4 gạch đầu dòng. Mỗi ý một dòng,
  dòng đầu là kết luận, không thêm thông tin không được hỏi. Bot chỉ trả lời tin gọi nó, không nhắc lại tin cũ. Câu trả
  lời dài quá mức thì bot tự viết lại cho gọn (cùng phiên, không tra thêm). Muốn dài thì ghi rõ "chi tiết", "phân tích
  kỹ", hoặc gõ `/sau`; dặn "trả lời ngắn hơn" thì bot nhớ trong cả cuộc trò chuyện.
- Bot học dần, ghi ra tệp văn bản bạn đọc và sửa được:
  - Ghi nhớ của từng hội thoại (dòng "Ghi nhớ" dưới mỗi hội thoại ở tab Hội thoại gắn): điều người hỏi dặn (cách trả
    lời, cách gọi), kết luận của từng ca, điều nhân viên kỹ thuật xác nhận, và các lần hỏi gần đây. Bot tự ghi; phiên mới
    của hội thoại vẫn đọc lại, gỡ rồi gắn lại hội thoại vẫn còn.
  - Kiến thức chung của trợ lý (thẻ "Kiến thức" của trợ lý): dùng cho mọi hội thoại. Bot đề xuất điều nhân viên kỹ thuật
    xác nhận hoặc đã kiểm chứng trong thư mục dự án, bạn duyệt mới dùng; bạn nhắn "@bot ghi nhớ: …" thì thêm luôn.
- Mỗi hội thoại dùng chung một phiên AI, ai hỏi cũng vậy, nên bot nhớ những gì đã nói. Phiên mới khi hội thoại im 24 giờ,
  sau 40 lượt, khi có người gõ `/xong`, hoặc khi trợ lý đổi sang kết nối khác. Các lượt trong một hội thoại chạy lần lượt.
- Lệnh trong hội thoại: `/hoi`, `/sau` (đào sâu), `/task` (tạo công việc), `/xong`, `/trangthai`, `/duan`. Reply vào tin
  của bot để hỏi tiếp.
- Một người nhắn nhiều tin rời: bot chờ hết khoảng gom tin (lâu hơn khi người đó còn đang gõ) rồi làm một lượt. Tin gửi
  thêm trong lúc bot đang tra được nạp thẳng vào lượt đó, giống nhắn thêm cho Claude Code khi nó đang làm, nên chỉ có một
  câu trả lời (Google Antigravity cũng vậy). Tin tiếp theo trong 10 phút (không cần reply) được nối vào ca vừa hỏi; gõ `/xong` để mở ca mới (và phiên
  mới).
- Bot trả lời bằng chính tài khoản đọc hội thoại: tin của bạn chỉ được xử lý khi gọi bot (lệnh, tên bot để tag, reply
  vào bot), còn lại là bạn trò chuyện bình thường. Bot nhận ra tin của chính nó nên không tự trả lời mình.
- Mỗi trợ lý chọn được model theo phiên bản (Sonnet 5.5, Opus 5.5...) và mức suy nghĩ (low đến max), riêng cho lượt thường
  và `/sau`; nút Kiểm tra chạy thử ngay. Với Google Antigravity thì chọn mức suy nghĩ ngay trong tên model. Mỗi hội thoại đặt được tên bot hiện trong tin (vd "🤖 Bot hỗ trợ").
- Câu hỏi về bảo mật, khoá, máy chủ, toàn bộ mã nguồn, chính bot... nhận cùng một câu từ chối. Ai bị chặn 3 lần trong 24
  giờ thì bị khoá 24 giờ và bạn được báo. Chặn nhầm thì xoá ở tab **Hội thoại gắn** (mục "Câu bị chặn trong 24 giờ").
  Bạn (chủ) không bao giờ bị tính lần chặn hay bị khoá.
- Hỏi cách một chức năng hoạt động hay một báo cáo tính ra sao (đếm gì, tính theo mốc nào, vì sao số liệu lệch) đều được
  trả lời bằng lời thường, không kèm mã. Bạn và nhân viên kỹ thuật hỏi chi tiết kỹ thuật cũng không bị chặn; hội thoại có
  nhân viên chăm sóc khách hàng cùng đọc vẫn chỉ thấy phần không kỹ thuật, phần kỹ thuật gửi riêng cho bạn.
- Trích dẫn (reply) tin của người khác rồi tag bot, chỉ cần tên bot: bot đọc tin đó, cả ảnh và video, biết ai gửi, và coi
  là việc mới.
- Tra cứu hết số bước mà chưa xong thì bot vẫn trả lời bằng những gì đã đọc, ghi "tra chưa hết".
- Bot tự phân loại cho ứng dụng (người trong hội thoại không thấy): hướng dẫn, cài đặt sai, do nền tảng (Facebook,
  Zalo...), nghi lỗi, đề xuất cải tiến, cần thêm thông tin, trò chuyện.
- Nghi lỗi của sản phẩm thì bot tự tạo công việc trong Deplao. Hội thoại có nhân viên chăm sóc khách hàng hoặc khách
  không thấy công việc hay chữ kỹ thuật nào; bạn nhận thông báo và ghi chú riêng. Công việc gồm tóm tắt, thông tin đã có,
  cả cuộc trao đổi, câu bot đã trả lời, ghi chú kỹ thuật, ảnh và video trong hội thoại (tệp đính kèm) và danh sách việc
  cần làm. Cùng lỗi gặp lại trong 14 ngày thì ghi thêm bình luận vào công việc cũ. Hội thoại toàn Kỹ thuật thấy dòng
  công việc, gõ `/task` để tạo công việc cho câu trả lời khác.
- Đề xuất cải tiến (chưa có tính năng, nhiều người dùng có thể cần): bot chỉ ghi nhận cho đội kỹ thuật xem xét, tạo công
  việc ưu tiên thường với các bước xem xét và quyết định, không hứa sẽ làm.
- Tin bot gửi vào hội thoại (tiến trình, từ chối, trả lời lệnh) theo ngôn ngữ chọn cho từng hội thoại, mặc định theo
  ngôn ngữ app.

Telegram: nên đọc hội thoại bằng tài khoản của bạn và trả lời bằng một bot riêng. Tra cứu thư mục dự án cần kết nối
Claude Code hoặc Google Antigravity.

## Các màn

- **Tổng quan**: thẻ Bắt đầu, kết nối nào dùng được kèm hạn mức, đang chạy gì, hôm nay đã dùng bao nhiêu, câu trả lời chờ duyệt.
- **Trợ lý**: tạo và sửa trợ lý (thư mục dự án, kiến thức, bảo mật, tự kiểm tra).
- **Hội thoại gắn**: hội thoại đã gắn với trợ lý, câu trả lời chờ duyệt, ghi nhớ, câu bị chặn.
- **Hoạt động**: hai tab. Lượt AI: mọi lượt, bấm một lượt để xem chi tiết (cả tệp AI đã đọc). Log: dò lỗi, tải về, sao chép chẩn đoán.
- **Cài đặt**: bật tắt kết nối, mức lưu nội dung, dùng chung; lưu ngay khi đổi. Phần Nâng cao đóng sẵn.

## Riêng tư

- Mặc định chỉ lưu 500 ký tự đầu và cuối của mỗi lượt, che số điện thoại, email, số tài khoản. Đổi ở Cài đặt.
- Log giữ 14 ngày, tối đa 200 MB.
- Nhân viên và phần mềm ngoài không dùng được gói của bạn, trừ khi bạn bật ở Cài đặt. Riêng Google Antigravity thì luôn
  chỉ mình bạn dùng.
- Token ChatGPT chỉ lưu mã hoá trên máy. Ứng dụng không đọc thông tin đăng nhập của Claude Code và Google Antigravity.
