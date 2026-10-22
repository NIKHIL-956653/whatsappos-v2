-- Demo brokerage for the eval harness: the same data tools/seed-demo.ts
-- creates, as plain SQL so CI (and a fresh Supabase project) can load it
-- without env vars. Idempotent: fixed UUIDs + ON CONFLICT DO NOTHING.
-- Agent phones are placeholders; nothing here is ever messaged.
--
-- Every eval cassette was recorded against exactly this data — the
-- listings snapshot is part of the system prompt, so changing a row here
-- changes the prompt and invalidates the recordings. Re-record after edits.

INSERT INTO brokerages (id, slug, name, twilio_phone_number, rera_permit, timezone, default_language, consent_mode, broker_phone, rera_disclosure_required, daily_anthropic_spend_cap_usd, per_conversation_hourly_cost_cap_usd, notification_channel)
VALUES ('00000000-0000-0000-0000-000000000001', 'dubai-sky-realty', 'Dubai Sky Realty', 'whatsapp:+14155238886', '12345', 'Asia/Dubai', 'en', 'always', '+971500000000', true, 10.00, 1.00, 'whatsapp')
ON CONFLICT (id) DO NOTHING;

-- Phase 3: the demo brokerage runs in placeholder mode so every eval run
-- exercises grounded rendering end to end (real brokerages default 'guard').
UPDATE brokerages SET grounding_mode = 'placeholders'
 WHERE id = '00000000-0000-0000-0000-000000000001';

INSERT INTO agents (id, brokerage_id, name, phone, notification_channel, languages, active) VALUES
('00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-000000000001', 'Pranav Sharma', '+971500000001', 'whatsapp', '{en,hi}', true),
('00000000-0000-0000-0000-00000000a002', '00000000-0000-0000-0000-000000000001', 'Layla Al-Mansouri', '+971500000002', 'whatsapp', '{en,ar}', true),
('00000000-0000-0000-0000-00000000a003', '00000000-0000-0000-0000-000000000001', 'Rakesh Iyer', '+971500000003', 'whatsapp', '{en,hi}', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO listings (id, brokerage_id, ref_no, title, area, building, bedrooms, bathrooms, sqft, price_aed, transaction, rent_period, status, agent_id, description, amenities, parking_spaces, furnished) VALUES
('00000000-0000-0000-0000-0000000001a1', '00000000-0000-0000-0000-000000000001', 'DSR-MG1-2BR-001', 'Marina Gate 1 — 2 Bedroom', 'Dubai Marina', 'Marina Gate 1', '2', 2.5, 1280, 2350000, 'sale', NULL, 'active', '00000000-0000-0000-0000-00000000a001', 'Two-bedroom apartment on a high floor in Marina Gate 1, partial marina view, fully fitted kitchen, covered parking, vacant on transfer.', '{ "gym": true, "pool": true, "concierge": true, "beach_access": false }'::jsonb, 1, false),
('00000000-0000-0000-0000-0000000001a2', '00000000-0000-0000-0000-000000000001', 'DSR-MG2-2BR-002', 'Marina Gate 2 — 2 Bedroom (Sea View)', 'Dubai Marina', 'Marina Gate 2', '2', 3, 1410, 2700000, 'sale', NULL, 'active', '00000000-0000-0000-0000-00000000a002', 'Spacious two-bedroom in Marina Gate 2 with full sea view, upgraded finishes, two covered parking spots, ready to move in.', '{ "gym": true, "pool": true, "concierge": true, "beach_access": true }'::jsonb, 2, false),
('00000000-0000-0000-0000-0000000001a3', '00000000-0000-0000-0000-000000000001', 'DSR-BAHAR-3BR-003', 'Bahar (JBR) — 3 Bedroom', 'Jumeirah Beach Residence', 'Bahar 4', '3', 4, 2050, 4200000, 'sale', NULL, 'active', '00000000-0000-0000-0000-00000000a002', 'Three-bedroom apartment in Bahar 4 with direct beach access, full sea and Marina view, two parking spaces, chiller free.', '{ "gym": true, "pool": true, "concierge": true, "beach_access": true }'::jsonb, 2, false),
('00000000-0000-0000-0000-0000000001a4', '00000000-0000-0000-0000-000000000001', 'DSR-DT-2BR-004', 'Downtown Boulevard — 2 Bedroom', 'Downtown Dubai', 'Boulevard Central Tower 1', '2', 3, 1450, 3100000, 'sale', NULL, 'active', '00000000-0000-0000-0000-00000000a001', 'Two-bedroom apartment with Burj Khalifa view in Boulevard Central, walking distance to Dubai Mall, includes one parking space.', '{ "gym": true, "pool": true, "concierge": true, "beach_access": false }'::jsonb, 1, false),
('00000000-0000-0000-0000-0000000001a5', '00000000-0000-0000-0000-000000000001', 'DSR-BB-1BR-005', 'Business Bay Tower — 1 Bedroom (Rent)', 'Business Bay', 'Business Bay Tower', '1', 2, 780, 95000, 'rent', 'yearly', 'active', '00000000-0000-0000-0000-00000000a003', 'One-bedroom apartment in Business Bay Tower, canal view, fully furnished, available immediately, four cheques.', '{ "gym": true, "pool": true, "concierge": false, "beach_access": false }'::jsonb, 1, true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO off_plan_projects (id, brokerage_id, project_name, developer, area, community, starting_price_aed, bedroom_options, expected_completion, payment_plan_summary, status, notes) VALUES
('00000000-0000-0000-0000-0000000002a1', '00000000-0000-0000-0000-000000000001', 'MAG 22', 'MAG Lifestyle Developments', 'Meydan', 'Meydan One', 950000, 'studio, 1BR, 2BR', '2027-06-30', '60/40 — 60% during construction, 40% on handover', 'active', 'Entry-level Meydan inventory; pulls in budget-conscious end-users and investors looking for sub-AED-1M ticket size.'),
('00000000-0000-0000-0000-0000000002a2', '00000000-0000-0000-0000-000000000001', 'Binghatti Hills', 'Binghatti Developers', 'Dubai Science Park', 'Dubai Science Park', 750000, 'studio, 1BR, 2BR', '2027-12-31', '50/50 — 50% during construction, 50% on handover', 'launching_soon', 'Launch event upcoming; high investor demand expected at this price point. Reserve early.'),
('00000000-0000-0000-0000-0000000002a3', '00000000-0000-0000-0000-000000000001', 'Sobha One', 'Sobha Realty', 'Sobha Hartland', 'Mohammed Bin Rashid City', 1600000, '1BR, 2BR, 3BR, 4BR', '2027-09-30', '60/40 post-handover — 60% during construction, 40% over 24 months post-handover', 'active', 'Golf course frontage. Sobha quality finish. Strong rental demand zone for handover.'),
('00000000-0000-0000-0000-0000000002a4', '00000000-0000-0000-0000-000000000001', 'Creek Waters', 'Emaar Properties', 'Dubai Creek Harbour', 'Dubai Creek Harbour', 1800000, '1BR, 2BR, 3BR', '2027-09-30', '80/20 — 80% during construction, 20% on handover', 'active', 'Direct creek views. Walking distance to Dubai Square. Emaar brand premium applies.'),
('00000000-0000-0000-0000-0000000002a5', '00000000-0000-0000-0000-000000000001', 'Beach Mansion at Emaar Beachfront', 'Emaar Properties', 'Dubai Harbour', 'Emaar Beachfront', 2800000, '1BR, 2BR, 3BR, 4BR', '2028-06-30', '80/20 — 80% during construction, 20% on handover', 'active', 'Private beach access. Higher floors have unobstructed Palm + sea views. Strong holiday-rental yield post-handover.'),
('00000000-0000-0000-0000-0000000002a6', '00000000-0000-0000-0000-000000000001', 'Damac Bay 2 by Cavalli', 'Damac Properties', 'Dubai Harbour', 'Dubai Harbour', 3200000, '1BR, 2BR, 3BR, 4BR, 5BR', '2028-03-31', '70/30 — 70% during construction, 30% on handover', 'active', 'Cavalli-branded interiors. Targets luxury investors who want a recognizable design label.'),
('00000000-0000-0000-0000-0000000002a7', '00000000-0000-0000-0000-000000000001', 'Como Residences', 'Nakheel', 'Palm Jumeirah', 'Palm Jumeirah', 25000000, '4BR, 5BR, 6BR, 7BR', '2028-12-31', '60/40 — 60% during construction, 40% on handover', 'active', 'Ultra-luxury full-floor residences on Palm Jumeirah. Trophy asset segment. Discreet HNW buyers only.')
ON CONFLICT (id) DO NOTHING;

INSERT INTO message_templates (brokerage_id, template_key, language, body) VALUES
('00000000-0000-0000-0000-000000000001', 'welcome_consent_gate', 'en', 'Hi, this is *{{brokerage_name}}* (RERA {{rera_permit}}). Our agents are with other clients right now, so I''ll get you started.

I''m the AI receptionist. I''ll quickly capture what you''re looking for, area, budget, bedrooms, timeline, and pull up matching listings from our inventory. The moment an agent is free, they take over.

Reply *1* to start with me now (faster).

Reply *2* to wait for a human agent.

Reply *STOP* at any time to opt out.'),
('00000000-0000-0000-0000-000000000001', 'welcome_consent_gate', 'ar', 'مرحباً، هذه *{{brokerage_name}}* (RERA {{rera_permit}}). موظفونا مشغولون مع عملاء آخرين الآن، لذا سأبدأ معك.

أنا المساعد الذكي. سأجمع بسرعة ما تبحث عنه: المنطقة، الميزانية، عدد غرف النوم، الإطار الزمني، وأعرض عليك القوائم المطابقة من مخزوننا. بمجرد أن يكون أحد الموظفين متاحاً، يتولى المحادثة.

اكتب *1* لتبدأ معي الآن (أسرع).

اكتب *2* لانتظار موظف بشري.

اكتب *STOP* في أي وقت لإلغاء الاشتراك.'),
('00000000-0000-0000-0000-000000000001', 'welcome_consent_gate', 'hi', 'नमस्ते, यह *{{brokerage_name}}* है (RERA {{rera_permit}}). हमारे एजेंट्स अभी दूसरे क्लाइंट्स के साथ हैं, इसलिए मैं आपकी शुरुआत करता हूँ।

मैं AI रिसेप्शनिस्ट हूँ। मैं जल्दी से आपकी ज़रूरतें कैप्चर करूँगा: इलाक़ा, बजट, बेडरूम्स, टाइमलाइन, और हमारी इन्वेंटरी से मैच करने वाली लिस्टिंग्स खींचूँगा। जैसे ही कोई एजेंट फ़्री होगा, वे ले लेंगे।

*1* रिप्लाई करें मेरे साथ शुरू करने के लिए (तेज़)।

*2* रिप्लाई करें एक मानव एजेंट का इंतज़ार करने के लिए।

*STOP* किसी भी समय रिप्लाई करें ऑप्ट आउट के लिए।'),
('00000000-0000-0000-0000-000000000001', 'welcome_consent_gate_short', 'en', 'Reply *1* to start with me, or *2* to wait for a human.'),
('00000000-0000-0000-0000-000000000001', 'welcome_consent_gate_short', 'ar', 'اكتب *1* لتبدأ معي، أو *2* لانتظار موظف بشري.'),
('00000000-0000-0000-0000-000000000001', 'welcome_consent_gate_short', 'hi', '*1* रिप्लाई करें मेरे साथ शुरू करने के लिए, या *2* एक मानव का इंतज़ार करने के लिए।'),
('00000000-0000-0000-0000-000000000001', 'opt_out_ack', 'en', '[PLACEHOLDER opt_out_ack] You''re opted out. We won''t message you again from this number.'),
('00000000-0000-0000-0000-000000000001', 'opt_out_ack', 'ar', '[PLACEHOLDER opt_out_ack] تم إلغاء اشتراكك. لن نراسلك مرة أخرى من هذا الرقم.'),
('00000000-0000-0000-0000-000000000001', 'opt_out_ack', 'hi', '[PLACEHOLDER opt_out_ack] आप ऑप्ट आउट हो गए हैं। हम इस नंबर से आपको दोबारा संदेश नहीं भेजेंगे।'),
('00000000-0000-0000-0000-000000000001', 'human_handoff_ack', 'en', 'Got it. I''ll pass this to one of our agents and they''ll be in touch with you shortly.'),
('00000000-0000-0000-0000-000000000001', 'human_handoff_ack', 'ar', 'تمام. سأمرر هذا إلى أحد موظفينا وسيتواصل معك قريباً.'),
('00000000-0000-0000-0000-000000000001', 'human_handoff_ack', 'hi', 'ठीक है। मैं यह हमारे एक एजेंट को पास कर दूँगा और वे जल्द आपसे संपर्क करेंगे।'),
('00000000-0000-0000-0000-000000000001', 'viewing_proposed', 'en', '[PLACEHOLDER viewing_proposed] I''ve asked {{agent_name}} to confirm the viewing. You''ll hear back shortly.'),
('00000000-0000-0000-0000-000000000001', 'viewing_proposed', 'ar', '[PLACEHOLDER viewing_proposed] طلبت من {{agent_name}} تأكيد المعاينة. ستصلك الإجابة قريباً.'),
('00000000-0000-0000-0000-000000000001', 'viewing_proposed', 'hi', '[PLACEHOLDER viewing_proposed] मैंने {{agent_name}} से विउइंग कन्फ़र्म करने को कहा है। आपको जल्द जवाब मिलेगा।'),
('00000000-0000-0000-0000-000000000001', 'viewing_confirmed', 'en', '[PLACEHOLDER viewing_confirmed] {{agent_name}} confirmed: {{listing_title}} on {{scheduled_at}}.'),
('00000000-0000-0000-0000-000000000001', 'viewing_confirmed', 'ar', '[PLACEHOLDER viewing_confirmed] أكّد {{agent_name}}: {{listing_title}} في {{scheduled_at}}.'),
('00000000-0000-0000-0000-000000000001', 'viewing_confirmed', 'hi', '[PLACEHOLDER viewing_confirmed] {{agent_name}} ने कन्फ़र्म किया: {{listing_title}} {{scheduled_at}} पर।'),
('00000000-0000-0000-0000-000000000001', 'viewing_cancelled_by_lead', 'en', '[PLACEHOLDER viewing_cancelled_by_lead] No problem — viewing cancelled. Want to reschedule?'),
('00000000-0000-0000-0000-000000000001', 'viewing_cancelled_by_lead', 'ar', '[PLACEHOLDER viewing_cancelled_by_lead] لا مشكلة، تم إلغاء المعاينة. هل تود إعادة جدولتها؟'),
('00000000-0000-0000-0000-000000000001', 'viewing_cancelled_by_lead', 'hi', '[PLACEHOLDER viewing_cancelled_by_lead] कोई बात नहीं, विउइंग रद्द हो गई। दोबारा शेड्यूल करना चाहेंगे?'),
('00000000-0000-0000-0000-000000000001', 'viewing_cancelled_by_agent', 'en', '[PLACEHOLDER viewing_cancelled_by_agent] {{agent_name}} can''t make {{scheduled_at}}. Suggest a new time?'),
('00000000-0000-0000-0000-000000000001', 'viewing_cancelled_by_agent', 'ar', '[PLACEHOLDER viewing_cancelled_by_agent] لا يستطيع {{agent_name}} الحضور في {{scheduled_at}}. هل تقترح وقتاً جديداً؟'),
('00000000-0000-0000-0000-000000000001', 'viewing_cancelled_by_agent', 'hi', '[PLACEHOLDER viewing_cancelled_by_agent] {{agent_name}} {{scheduled_at}} पर नहीं आ सकते। नया समय सुझाएँ?'),
('00000000-0000-0000-0000-000000000001', 'listing_status_changed', 'en', '[PLACEHOLDER listing_status_changed] Quick update — {{listing_title}} is no longer available. Here are similar options.'),
('00000000-0000-0000-0000-000000000001', 'listing_status_changed', 'ar', '[PLACEHOLDER listing_status_changed] تحديث سريع، {{listing_title}} لم يعد متاحاً. إليك خيارات مشابهة.'),
('00000000-0000-0000-0000-000000000001', 'listing_status_changed', 'hi', '[PLACEHOLDER listing_status_changed] क्विक अपडेट — {{listing_title}} अब उपलब्ध नहीं है। ये रहे समान विकल्प।'),
('00000000-0000-0000-0000-000000000001', 'ai_outage_fallback', 'en', '[PLACEHOLDER ai_outage_fallback] Thanks for reaching out! I''m catching up on a high volume of messages and will respond shortly.'),
('00000000-0000-0000-0000-000000000001', 'ai_outage_fallback', 'ar', '[PLACEHOLDER ai_outage_fallback] شكراً لتواصلك. أنا أعالج عدداً كبيراً من الرسائل وسأرد عليك قريباً.'),
('00000000-0000-0000-0000-000000000001', 'ai_outage_fallback', 'hi', '[PLACEHOLDER ai_outage_fallback] संपर्क के लिए धन्यवाद। मैं अभी बहुत सारे संदेशों पर काम कर रहा हूँ और जल्द जवाब दूँगा।'),
('00000000-0000-0000-0000-000000000001', 'after_hours_stamp', 'en', '[PLACEHOLDER after_hours_stamp] (After-hours — your agent will confirm in the morning.)'),
('00000000-0000-0000-0000-000000000001', 'after_hours_stamp', 'ar', '[PLACEHOLDER after_hours_stamp] (خارج ساعات الدوام، سيؤكد موظفك في الصباح.)'),
('00000000-0000-0000-0000-000000000001', 'after_hours_stamp', 'hi', '[PLACEHOLDER after_hours_stamp] (कार्य घंटों के बाहर, आपका एजेंट सुबह कन्फ़र्म करेगा।)'),
('00000000-0000-0000-0000-000000000001', 'followup_24h', 'en', '[PLACEHOLDER followup_24h] Hi again — circling back on the listing you asked about. Still interested?'),
('00000000-0000-0000-0000-000000000001', 'followup_24h', 'ar', '[PLACEHOLDER followup_24h] أهلاً مرة أخرى، أعود إلى القائمة التي سألت عنها. لا تزال مهتماً؟'),
('00000000-0000-0000-0000-000000000001', 'followup_24h', 'hi', '[PLACEHOLDER followup_24h] फिर नमस्ते — आपने जिस लिस्टिंग के बारे में पूछा था उस पर वापस आ रहा हूँ। अभी भी रुचि है?'),
('00000000-0000-0000-0000-000000000001', 'followup_48h', 'en', '[PLACEHOLDER followup_48h] Following up one more time. Reply STOP to opt out, or let me know if you''d like to schedule a viewing.'),
('00000000-0000-0000-0000-000000000001', 'followup_48h', 'ar', '[PLACEHOLDER followup_48h] متابعة أخيرة. اكتب STOP لإلغاء الاشتراك، أو أخبرني إن أردت جدولة معاينة.'),
('00000000-0000-0000-0000-000000000001', 'followup_48h', 'hi', '[PLACEHOLDER followup_48h] एक बार और फ़ॉलो अप कर रहा हूँ। STOP रिप्लाई करें ऑप्ट आउट के लिए, या बताएँ अगर विउइंग शेड्यूल करना चाहते हैं।')
ON CONFLICT (brokerage_id, template_key, language) DO NOTHING;
