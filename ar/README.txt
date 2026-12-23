얼굴 필터에 쓰는 파일 (Google MediaPipe, Apache License 2.0 — LICENSE 참고)
- vision_bundle.mjs, vision_wasm_internal.* : @mediapipe/tasks-vision 0.10.35
  (1.0.0 부터는 사용 통계를 구글로 보내서 일부러 이 버전을 써요. 올리지 마세요.)
- face_landmarker.task : 공식 얼굴 모델 float16 v1 (sha256 64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff)
얼굴 인식은 모두 폰 안에서만 하고, 사진·영상·얼굴 정보를 밖으로 보내지 않아요.
