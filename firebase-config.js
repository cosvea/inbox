// ① Firebase 콘솔 → 프로젝트 설정(톱니바퀴) → 일반 → "내 앱"의 웹 앱에서
//    firebaseConfig 값을 복사해서 아래에 그대로 붙여넣으세요.
//    (이 값은 공개돼도 괜찮아요. 데이터 보호는 firestore.rules가 담당해요.)
export const firebaseConfig = {
  apiKey: "AIzaSyAUzYivlepBzQDps0JtsUuXEIoZTBDpfqQ",
  authDomain: "instadm-ae02f.firebaseapp.com",
  projectId: "instadm-ae02f",
  storageBucket: "instadm-ae02f.firebasestorage.app",
  messagingSenderId: "727513604571",
  appId: "1:727513604571:web:1b8e7f2e69f1a8c80e47fe"
};

// ② 앱 이름 (화면 위쪽, 로그인 화면에 표시돼요)
//    홈 화면 아이콘 아래 이름은 manifest.webmanifest와 index.html에서 바꿔요.
export const APP_NAME = "DM";
export const PUSH_SERVER_URL = "https://dm-push.alclsalcls9999.workers.dev/";
