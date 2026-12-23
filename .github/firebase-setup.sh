#!/usr/bin/env bash
# 처음 한 번만: 깃허브 cosvea/inbox 의 규칙 게시 작업에 "Firestore 규칙 게시" 권한만 줘요. 키는 만들지 않아요.
# 여러 번 실행해도 괜찮아요. 되돌리기: gcloud iam service-accounts delete rules-deployer@instadm-ae02f.iam.gserviceaccount.com --project instadm-ae02f
main() {
  set -euo pipefail
  local P=instadm-ae02f N=727513604571 REPO=1494114733
  local SA="rules-deployer@$P.iam.gserviceaccount.com" COND
  COND="assertion.repository_id=='$REPO' && assertion.ref=='refs/heads/main' && assertion.workflow_ref.endsWith('/.github/workflows/firestore-rules.yml@refs/heads/main')"
  trap 'echo; echo "❌ 중간에 멈췄어요. 이 화면을 캡처해서 보내 주세요."' ERR
  set -E
  retry() { local i; for i in 1 2 3 4 5 6; do "$@" > /dev/null 2> /tmp/fb-err && return 0; sleep 10; done; cat /tmp/fb-err; return 1; }

  echo "1/4 필요한 기능 켜는 중... (1분쯤)"
  gcloud services enable iam.googleapis.com cloudresourcemanager.googleapis.com iamcredentials.googleapis.com sts.googleapis.com firebaserules.googleapis.com --project "$P" --quiet
  echo "2/4 규칙 게시 전용 계정 만드는 중..."
  gcloud iam service-accounts describe "$SA" --project "$P" > /dev/null 2>&1 ||
    retry gcloud iam service-accounts create rules-deployer --project "$P" --display-name "GitHub rules deployer"
  echo "3/4 깃허브 연결하는 중..."
  gcloud iam workload-identity-pools describe github --project "$P" --location global > /dev/null 2>&1 ||
    retry gcloud iam workload-identity-pools create github --project "$P" --location global --display-name "GitHub"
  local V=create-oidc
  if gcloud iam workload-identity-pools providers describe inbox --project "$P" --location global --workload-identity-pool github > /dev/null 2>&1; then V=update-oidc; fi
  retry gcloud iam workload-identity-pools providers "$V" inbox --project "$P" --location global --workload-identity-pool github \
    --issuer-uri "https://token.actions.githubusercontent.com" \
    --attribute-mapping "google.subject=assertion.sub,attribute.repository_id=assertion.repository_id" \
    --attribute-condition "$COND"
  echo "4/4 권한 주는 중..."
  retry gcloud projects add-iam-policy-binding "$P" --member "serviceAccount:$SA" --role roles/firebaserules.admin --condition None --quiet
  retry gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$P" --role roles/iam.workloadIdentityUser \
    --member "principalSet://iam.googleapis.com/projects/$N/locations/global/workloadIdentityPools/github/attribute.repository_id/$REPO" --quiet
  echo; echo "✅ 다 됐어요! 클로드에게 '설정 끝'이라고 말해 주세요."
}
main
