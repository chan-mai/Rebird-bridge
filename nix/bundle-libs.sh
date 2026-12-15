# shellcheck shell=bash

# ELFが参照する共有ライブラリを$out/libへ複製, 元パッケージへの参照を除去
# 使用前に$keepPathsへ複製対象外のstore pathを空白区切りで設定
bundleLibs() {
    local libdir=$out/lib
    local -A bundled=()
    local -a roots=("$@")
    local -a queue=("$@")
    local file needed dir rpath name keep ref

    mkdir -p "$libdir"
    for file in "$libdir"/*; do
        [[ -e $file ]] && bundled[$(basename "$file")]=1
    done

    isKept() {
        for keep in $keepPaths; do
            [[ $1 == "$keep" || $1 == "$keep"/* ]] && return 0
        done
        [[ $1 == "$out" || $1 == "$out"/* ]]
    }

    while ((${#queue[@]})); do
        file=${queue[0]}
        queue=("${queue[@]:1}")
        rpath=$(patchelf --print-rpath "$file")
        for needed in $(patchelf --print-needed "$file"); do
            [[ -n ${bundled[$needed]-} ]] && continue
            for dir in ${rpath//:/ }; do
                dir=${dir//\$ORIGIN/$(dirname "$file")}
                [[ -e $dir/$needed ]] || continue
                if ! isKept "$dir"; then
                    cp -L "$dir/$needed" "$libdir/"
                    chmod u+w "$libdir/$needed"
                    bundled[$needed]=1
                    queue+=("$libdir/$needed")
                fi
                break
            done
        done
    done

    local keepRpath
    keepRpath=$(for keep in $keepPaths; do [[ -d $keep/lib ]] && printf ':%s/lib' "$keep"; done)
    for file in "$libdir"/*; do
        patchelf --set-rpath "\$ORIGIN$keepRpath" "$file"
    done
    for file in "${roots[@]}"; do
        patchelf --set-rpath "\$ORIGIN:$libdir$keepRpath" "$file"
    done

    local -a targets=()
    for ref in $(grep -raoh "$NIX_STORE/[a-z0-9]\{32\}-[^/[:space:][:cntrl:]\"]*" "$out" | sort -u); do
        isKept "$ref" || targets+=(-t "$ref")
    done
    if ((${#targets[@]})); then
        find "$out" -type f -exec remove-references-to "${targets[@]}" {} +
    fi
}
