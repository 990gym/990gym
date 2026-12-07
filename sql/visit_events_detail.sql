-- 카드 등록 실패 사유 (토스가 돌려준 코드·문구). 개인정보는 담지 않는다.
-- stage = 'card_err' : 카드창이 열리지 않았거나 닫힘 (requestBillingAuth 가 거절됨)
-- stage = 'fail'     : 토스가 실패 주소로 돌려보냄
alter table public.visit_events add column if not exists detail text;
