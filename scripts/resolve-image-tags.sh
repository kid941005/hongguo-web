#!/usr/bin/env bash
# 由 .github/workflows/docker.yml 的 image job 调用：按本次 ref 与已发布 GitHub Release 解析镜像标签。
# 不把“当前最新版本”写死在任何文件里；每次构建都读取仓库已发布版本，再决定是否允许移动 :latest。
set -euo pipefail

: "${REF_TYPE:?缺少 REF_TYPE}"
: "${REF_NAME:?缺少 REF_NAME}"
: "${REPOSITORY:?缺少 REPOSITORY}"
DOCKERHUB_USERNAME="${DOCKERHUB_USERNAME:-}"

ghcr="ghcr.io/$(printf '%s' "${REPOSITORY}" | tr '[:upper:]' '[:lower:]')"
name="$(printf '%s' "${REPOSITORY#*/}" | tr '[:upper:]' '[:lower:]')"
dh_user="$(printf '%s' "${DOCKERHUB_USERNAME}" | tr '[:upper:]' '[:lower:]')"
dh_repo=""
if [ -n "${dh_user}" ]; then
  dh_repo="docker.io/${dh_user}/${name}"
fi
case "${dh_repo}" in
  *[!a-z0-9._/-]*)
    echo "DOCKERHUB_USERNAME 含非法字符" >&2
    exit 1
    ;;
esac

if [ "${REF_TYPE}" = "tag" ]; then
  version="${REF_NAME#v}"
  # 写 GitHub Outputs 前做字符白名单校验，阻止换行/元字符注入镜像 tag。
  case "${version}" in
    ''|.*|-*|*[!0-9A-Za-z._-]*)
      echo "非法 tag 版本号: ${REF_NAME}" >&2
      exit 1
      ;;
  esac
  if ! printf '%s' "${version}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo "镜像发布版本必须是纯 x.y.z: ${REF_NAME}" >&2
    exit 1
  fi

  # 已正式发布的稳定 Release（排除草稿/预发布）。当前 tag 的 Release 要到后面的 release job 才创建，
  # 所以此时列表里最多只有比它旧的成功发布；当前版本只要不小于最高已发布版本，才可推进 latest。
  # RELEASED_TAGS 仅用于离线回归测试（每行一个 tag），生产不设置。
  if [ "${RELEASED_TAGS+x}" = x ]; then
    released="${RELEASED_TAGS}"
  else
    released="$(gh release list --repo "${REPOSITORY}" --limit 1000 --json tagName,isDraft,isPrerelease --jq '.[] | select(.isDraft == false and .isPrerelease == false) | .tagName')"
  fi
  released_versions="$(printf '%s\n' "${released}" | sed -n 's/^v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$/\1/p')"
  highest_version="$(printf '%s\n%s\n' "${released_versions}" "${version}" | sed '/^$/d' | sort -V | tail -n 1)"
  publish_latest=false
  if [ "${version}" = "${highest_version}" ]; then
    publish_latest=true
  fi

  # 版本号标签始终只指向本次构建；latest 只属于最高已发布版本，重跑旧 tag 不得让它倒退。
  tags="${ghcr}:${version}"
  if [ "${publish_latest}" = "true" ]; then
    tags="${tags},${ghcr}:latest"
  fi
  if [ -n "${dh_repo}" ]; then
    tags="${tags},${dh_repo}:${version}"
    if [ "${publish_latest}" = "true" ]; then
      tags="${tags},${dh_repo}:latest"
    fi
  fi
else
  # 非 tag 只允许 main 分支产出 edge；其他分支一律失败退出，不产出可被 dispatch 的 edge 标签。
  if [ "${REF_TYPE}" != "branch" ] || [ "${REF_NAME}" != "main" ]; then
    echo "拒绝为非 main 分支/非 v* tag 构建镜像: ref_type=${REF_TYPE} ref=${REF_NAME}" >&2
    exit 1
  fi
  version=edge
  publish_latest=false
  tags="${ghcr}:edge"
  if [ -n "${dh_repo}" ]; then
    tags="${tags},${dh_repo}:edge"
  fi
fi

case "${tags}" in
  *[!a-z0-9._/:,-]*)
    echo "镜像标签含非法字符" >&2
    exit 1
    ;;
esac

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "tags=${tags}"
    echo "version=${version}"
    echo "dockerhub=${dh_repo}"
    echo "publish_latest=${publish_latest}"
  } >> "${GITHUB_OUTPUT}"
else
  printf 'tags=%s\nversion=%s\ndockerhub=%s\npublish_latest=%s\n' "${tags}" "${version}" "${dh_repo}" "${publish_latest}"
fi
