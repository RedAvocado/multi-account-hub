// Generate independent permessage-deflate fixtures with Go's standard compressor.
package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"encoding/base64"
	"fmt"
	"os"
)

func main() {
	var buf bytes.Buffer
	w, err := flate.NewWriter(&buf, flate.BestSpeed)
	if err != nil {
		panic(err)
	}
	scan := bufio.NewScanner(os.Stdin)
	for scan.Scan() {
		buf.Reset()
		w.Reset(&buf)
		if _, err := w.Write(scan.Bytes()); err != nil {
			panic(err)
		}
		if err := w.Flush(); err != nil {
			panic(err)
		}
		b := buf.Bytes()
		if len(b) < 4 || !bytes.Equal(b[len(b)-4:], []byte{0, 0, 255, 255}) {
			panic("flush")
		}
		fmt.Println(base64.StdEncoding.EncodeToString(b[:len(b)-4]))
	}
	if err := scan.Err(); err != nil {
		panic(err)
	}
}
