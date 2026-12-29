package orbibrowser

import "os"

func private(st os.FileInfo) bool { return st.Mode()&os.ModeSymlink == 0 }
